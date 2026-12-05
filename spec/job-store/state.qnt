// The state of the background-job store that the model tracks.
//
// The store is a directory that several Pi processes and job runners share. Locks, results,
// markers and removal intents are files there. A process can die between any two of its
// file operations, so every multi-step operation leaves a visible intermediate state in this
// record, and the next process must finish it or roll it back.
module state {
  // ---------------------------------------------------------------- Bounds
  // Two Pi processes, two jobs and two sessions cover every race between a pair of actors.
  pure val PROCS = Set("p1", "p2")
  pure val JOBS = Set("j1", "j2")
  pure val SESSIONS = Set("s1", "s2")
  // A process can crash and come back this many times. Each restart is a new incarnation, so
  // its pid and start token differ from the one that died.
  pure val MAX_INC = 2
  // At most this many unfinished native jobs at once (64 in the code).
  pure val LIMIT = 1
  // Exit codes a command can end with: 0 completes, anything else fails.
  pure val CODES = Set(0, 1)
  // tool is the background_job reap action. expired is the auto-reap of a retrieved job.
  pure val MODES = Set("tool", "expired")

  // ---------------------------------------------------------------- Locks
  // Directory locks with an owner file. The holder is a process incarnation. A lock is taken
  // over only when its holder is provably dead.
  type Holder = LkFree | LkHeld((str, int))

  //   LkSession  one per session id. start, auto-reap and worker reap
  //   LkState    the start reservations and the limit
  //   LkJob      one per job. output reads and every reap
  //   LkRetention  host-wide, only around removal
  type Lock = LkSession(str) | LkState | LkJob(str) | LkRetention

  pure val ALL_LOCKS: Set[Lock] = Set(LkState, LkRetention)
    .union(SESSIONS.map(x => LkSession(x)))
    .union(JOBS.map(j => LkJob(j)))

  // The documented order: Session before State or Job, Job before Retention.
  pure def rank(l: Lock): int = match l {
    | LkSession(_) => 1
    | LkState => 2
    | LkJob(_) => 3
    | LkRetention => 4
  }

  // ---------------------------------------------------------------- Jobs
  //   DirNone  never created
  //   DirLive  jobs/<id>/ exists
  //   DirTomb  renamed to jobs/<id>.removing-<pid>-<nonce>/ by a removal
  //   DirGone  deleted. Final
  type Dir = DirNone | DirLive | DirTomb | DirGone

  // result.json. Published once with link(), never overwritten.
  type Outcome = NoRes | Done(str)

  // jobs/.<id>.removal.json
  //   Pending     a removal decided to delete the job and has not finished
  //   Receipt     a crashed removal was finished by cleanup. Readers get the result for 24 h
  //   OldReceipt  a receipt older than 24 h. Cleanup deletes it
  type Intent = NoIntent | Pending | Receipt | OldReceipt

  // The runner process in the job's pane.
  //   RGate      waiting for launch-ready. Gives up if its starter dies or a result appears
  //   RRun       the command runs
  //   RExited    the command exited with this code. The runner has not published yet
  //   RDone      published or gave up, and exited
  //   RDead      killed before publishing
  type Runner = RNone | RGate | RRun | RExited(int) | RDone | RDead

  type Job = {
    dir: Dir,
    session: str,
    // The incarnation that started the job (metadata.ownerPid and ownerToken).
    owner: (str, int),
    launch: bool,
    result: Outcome,
    // Ghost: what the first publisher wrote.
    published: Outcome,
    // cancel-requested exists.
    cancel: bool,
    notified: bool,
    // retrieved-at exists. Starts the auto-reap clock.
    retrieved: bool,
    // How often retrieved-at was written. Each output read restarts the clock.
    retrievals: int,
    intent: Intent,
    // The 30 second start grace has passed.
    grace: bool,
    runner: Runner,
    // The job's tmux pane exists, alive or dead. A dead pane stays until it is killed or reaped.
    pane: bool,
    // Ghost: the command exited on its own before anyone asked to cancel it.
    naturalExit: bool,
    // Ghost: the runner published the result.
    byRunner: bool,
    // Ghost: a reaper checked that the job was finished and its command gone.
    decided: bool,
    // Ghost: a live job directory was deleted without being renamed first.
    deletedLive: bool,
  }

  pure val NO_JOB: Job = {
    dir: DirNone,
    session: "",
    owner: ("", 0),
    launch: false,
    result: NoRes,
    published: NoRes,
    cancel: false,
    notified: false,
    retrieved: false,
    retrievals: 0,
    intent: NoIntent,
    grace: false,
    runner: RNone,
    pane: false,
    naturalExit: false,
    byRunner: false,
    decided: false,
    deletedLive: false,
  }

  // ---------------------------------------------------------------- Processes
  // What a reader reported. VGone is "not found or already reaped".
  type View = NoView | VGone | VStatus(str)

  // One operation in flight per process. stage names the file operation it last finished.
  //   kind   idle, start, read, output, cancel or reap
  //   held   the locks it holds, in the order it took them
  //   seen   readers: the result when the read began
  //   fast   reap: a verified removal intent existed, so the reap only finishes it
  //   cand   readers: what the pane probe found, running or dead
  //   mark   auto-reap: the retrieval it saw when it began
  type Op = {
    kind: str,
    job: str,
    stage: str,
    mode: str,
    sess: str,
    held: List[Lock],
    seen: Outcome,
    fast: bool,
    cand: str,
    mark: int,
  }

  pure val IDLE: Op = {
    kind: "idle",
    job: "",
    stage: "",
    mode: "",
    sess: "",
    held: [],
    seen: NoRes,
    fast: false,
    cand: "",
    mark: 0,
  }

  type Proc = {
    up: bool,
    inc: int,
    op: Op,
    // The last finished read: which job, what it reported, and the result when it began.
    viewJob: str,
    view: View,
    viewSeen: Outcome,
  }

  type S = {
    procs: str -> Proc,
    jobs: str -> Job,
    locks: Lock -> Holder,
    // Ghosts for witnesses: locks taken over from dead holders, starts refused by the limit,
    // and rare things that happened (see `note` in ops.qnt).
    steals: int,
    refused: int,
    events: Set[str],
  }

  pure val initialState: S = {
    procs: PROCS.mapBy(_ => {
      up: true, inc: 0, op: IDLE, viewJob: "", view: NoView, viewSeen: NoRes,
    }),
    jobs: JOBS.mapBy(_ => NO_JOB),
    locks: ALL_LOCKS.mapBy(_ => LkFree),
    steals: 0,
    refused: 0,
    events: Set(),
  }

  // ---------------------------------------------------------------- Accessors
  pure def job(x: S, j: str): Job = if (x.jobs.keys().contains(j)) x.jobs.get(j) else NO_JOB

  pure val NO_PROC: Proc =
    { up: false, inc: 0, op: IDLE, viewJob: "", view: NoView, viewSeen: NoRes }

  pure def proc(x: S, p: str): Proc = if (x.procs.keys().contains(p)) x.procs.get(p) else NO_PROC

  pure def opOf(x: S, p: str): Op = proc(x, p).op

  pure def me(x: S, p: str): (str, int) = (p, proc(x, p).inc)

  pure def setJob(x: S, j: str, r: Job): S = x.with("jobs", x.jobs.put(j, r))

  pure def setProc(x: S, p: str, r: Proc): S = x.with("procs", x.procs.put(p, r))

  pure def setOp(x: S, p: str, o: Op): S = setProc(x, p, proc(x, p).with("op", o))

  pure def isIdle(x: S, p: str): bool = proc(x, p).up and opOf(x, p).kind == "idle"

  pure def at(x: S, p: str, kind: str, stage: str): bool =
    proc(x, p).up and opOf(x, p).kind == kind and opOf(x, p).stage == stage

  // The incarnation is gone: crashed, or replaced by a restart.
  pure def incDead(x: S, who: (str, int)): bool =
    not(proc(x, who._1).up) or proc(x, who._1).inc != who._2

  pure def holderDead(x: S, h: Holder): bool = match h {
    | LkFree => true
    | LkHeld(who) => incDead(x, who)
  }

  pure def holderOf(x: S, l: Lock): Holder =
    if (x.locks.keys().contains(l)) x.locks.get(l) else LkFree

  pure def created(x: S, j: str): bool = job(x, j).dir != DirNone

  pure def live(x: S, j: str): bool = job(x, j).dir == DirLive

  pure def terminal(r: Outcome): bool = r != NoRes

  pure def statusOf(r: Outcome): str = match r {
    | NoRes => ""
    | Done(st) => st
  }

  pure def runnerAlive(r: Runner): bool = match r {
    | RGate => true
    | RRun => true
    | RExited(_) => true
    | _ => false
  }

  // process.json names a live command.
  pure def commandAlive(r: Runner): bool = r == RRun

  // A removal intent that still holds the job's record.
  pure def intentServes(i: Intent): bool = i == Pending or i == Receipt
}
