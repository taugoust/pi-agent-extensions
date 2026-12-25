// Background jobs, log watches and their notifications.
//
//   NoJob ─start─▶ JobRunning ─finish─▶ JobFinished ─reap─▶ JobReaped
//                      └──cancel──▶ JobCancelled ──reap──┘
//
//   NoWatch ─watch─▶ Watching ─scan…─▶ WatchDone   (only once the job ended and the log is drained)
//
// A job belongs to the root session or to an attempt. When an attempt stops or is reaped,
// its running jobs are cancelled (attempts.qnt), so no job outlives the worker that owns it.
module jobs {
  import state.* from "./state"
  import queries.* from "./queries"

  pure def setJob(s: S, j: str, x: Job): S = s.with("jobs", s.jobs.set(j, x))

  pure def setWatch(s: S, j: str, x: Watch): S = s.with("watches", s.watches.set(j, x))

  pure def canJobStart(s: S, j: str, o: Owner): bool = job(s, j).phase == NoJob and canAct(s, o)

  pure def doJobStart(s: S, j: str, o: Owner): S =
    setJob(s, j, emptyJob.with("phase", JobRunning).with("owner", o))

  pure def canJobOutput(s: S, j: str): bool =
    job(s, j).phase == JobRunning and job(s, j).log < MAX_LOG

  // Progress rearms stall observation, not its one notice per job run (#917).
  pure def progress(x: Job): Job = x.with("quiet", 0).with("progressKnown", true)

  pure def doJobOutput(s: S, j: str): S =
    setJob(s, j, progress(job(s, j)).with("log", job(s, j).log + 1))

  pure def jobStalled(s: S, j: str): bool = and {
    job(s, j).phase == JobRunning, job(s, j).progressKnown, job(s, j).quiet == 2,
  }
  pure def canJobQuiet(s: S, j: str): bool = and {
    job(s, j).phase == JobRunning, reachable(s, job(s, j).owner),
    job(s, j).quiet < 2 or not(job(s, j).progressKnown),
  }
  pure def doJobQuiet(s: S, j: str): S = setJob(s, j, job(s, j)
    .with("quiet", if (job(s, j).progressKnown) job(s, j).quiet + 1 else 0)
    .with("progressKnown", true))
  pure def canJobCpu(s: S, j: str): bool =
    job(s, j).phase == JobRunning and reachable(s, job(s, j).owner)
  pure def doJobCpu(s: S, j: str): S = setJob(s, j, progress(job(s, j)))
  pure def canJobUnknown(s: S, j: str): bool = canJobCpu(s, j)
  pure def doJobUnknown(s: S, j: str): S = setJob(s, j,
    job(s, j).with("quiet", 0).with("progressKnown", false))
  pure def canJobStallNotify(s: S, j: str): bool = and {
    jobStalled(s, j), not(job(s, j).stallNotified), reachable(s, job(s, j).owner),
  }
  pure def doJobStallNotify(s: S, j: str): S =
    setJob(s, j, job(s, j).with("stallNotified", true))

  pure def canJobFinish(s: S, j: str): bool = job(s, j).phase == JobRunning

  pure def doJobFinish(s: S, j: str): S =
    setJob(s, j, progress(job(s, j)).with("phase", JobFinished).with("stallNotified", false))

  pure def canJobCancel(s: S, j: str): bool =
    job(s, j).phase == JobRunning and canAct(s, job(s, j).owner)

  pure def doJobCancel(s: S, j: str): S =
    setJob(s, j, progress(job(s, j)).with("phase", JobCancelled).with("stallNotified", false))

  // The completion reaches the owner exactly once. The flag lives with the job, not with one
  // session branch, so a reload or a branch switch can't repeat it.
  pure def canJobNotify(s: S, j: str): bool = and {
    Set(JobFinished, JobCancelled).contains(job(s, j).phase),
    not(job(s, j).notified),
    reachable(s, job(s, j).owner),
  }

  pure def doJobNotify(s: S, j: str): S = setJob(s, j, job(s, j).with("notified", true))

  // A job is reaped once its owner saw it, or once the owner is gone and can never see it.
  // Reaping drains and ends the job's watch, so a watch can't outlive its job.
  pure def canJobReap(s: S, j: str): bool = and {
    Set(JobFinished, JobCancelled).contains(job(s, j).phase),
    job(s, j).notified or ownerGone(s, job(s, j).owner),
    canAct(s, job(s, j).owner) or (ownerGone(s, job(s, j).owner) and s.up),
  }

  pure def doJobReap(s: S, j: str): S = {
    val s2 = setJob(s, j, job(s, j).with("phase", JobReaped))
    if (s2.watches.get(j).phase == Watching)
      setWatch(s2, j, { phase: WatchDone, scanned: job(s2, j).log })
    else s2
  }

  // ---------------------------------------------------------------- Watches
  pure def canWatch(s: S, j: str): bool = and {
    s.watches.get(j).phase == NoWatch,
    Set(JobRunning, JobFinished, JobCancelled).contains(job(s, j).phase),
    canAct(s, job(s, j).owner),
  }

  pure def doWatch(s: S, j: str): S = setWatch(s, j, { phase: Watching, scanned: 0 })

  // A scan reads one chunk. Reading is bounded, so a large backlog takes several scans.
  pure def canScan(s: S, j: str): bool =
    s.watches.get(j).phase == Watching and s.watches.get(j).scanned < job(s, j).log

  pure def doScan(s: S, j: str): S =
    setWatch(s, j, s.watches.get(j).with("scanned", s.watches.get(j).scanned + 1))

  // A watch completes only after its job ended and every line was scanned.
  pure def canWatchDone(s: S, j: str): bool = and {
    s.watches.get(j).phase == Watching,
    jobTerminal(job(s, j).phase),
    s.watches.get(j).scanned == job(s, j).log,
  }

  pure def doWatchDone(s: S, j: str): S = setWatch(s, j, s.watches.get(j).with("phase", WatchDone))
}
