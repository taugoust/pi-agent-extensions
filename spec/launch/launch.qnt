// Every move of the launch protocol as a pair of pure functions: `canX` is the guard and
// `doX` the effect. The parent moves need a running parent. The worker and gate moves are
// what the processes do on their own.
module launch {
  import state.* from "./state"

  // ---------------------------------------------------------------- Begin
  // A new attempt. The first one gets the task. A later one is a resume, and needs its
  // predecessor proven stopped and decided:
  //   started   the successor copies its session and is told to continue it
  //   noEffect  the successor starts over from the same source with the same prompt
  // An attempt that is neither can't be resumed, because nobody knows what its session holds.
  pure def resumable(a: Att): bool =
    a.rec != RecLaunching and not(procAlive(a)) and (a.started or a.noEffect)

  // Only the latest attempt can still run (`liveIsLatest`), so checking it is enough.
  // Reconcile only an exact current undecided attempt. A dispatched receipt is positive
  // evidence even while live. Not-dispatched is safe only after process death. Queued,
  // missing and ambiguous evidence are never sufficient.
  pure def initialRecoveryDecision(facts: RecoveryFacts): str =
    if (and {
      facts.currentAttempt,
      facts.exactWorkerEpoch,
      facts.undecidedLaunch,
      facts.dispatchEvidence == EvidenceDispatched,
    })
      "reconcileDispatched"
    else if (and {
      facts.currentAttempt,
      facts.exactWorkerEpoch,
      facts.undecidedLaunch,
      facts.dispatchEvidence == EvidenceNotDispatched,
      facts.processDead,
    })
      "reconcileNoEffect"
    else "retainRecovery"

  pure def canBegin(s: S): bool = and {
    s.up,
    latest(s) < MAX_ATTEMPT,
    latest(s) == 0 or resumable(att(s, latest(s))),
  }

  pure def doBegin(s: S): S = {
    val l = latest(s)
    val prev = att(s, l)
    val source = if (l == 0) 0 else if (prev.started) l else prev.source
    val prompt = if (l == 0) PromptTask
      else if (prev.started) PromptContinue
      else prev.prompt
    setAtt(s, l + 1, noAttempt
      .with("rec", RecLaunching)
      .with("epoch", s.epoch)
      .with("source", source)
      .with("prompt", prompt))
  }

  // ---------------------------------------------------------------- The launcher's writes
  // Only the launcher that made the attempt writes its files, and only until it fails.
  // A restarted parent never continues a half written launch. launch.lock refuses that.
  pure def mine(s: S, n: int): bool = and {
    s.up,
    known(s, n),
    att(s, n).rec == RecLaunching,
    att(s, n).epoch == s.epoch,
    not(att(s, n).failing),
  }

  pure def canLock(s: S, n: int): bool = mine(s, n) and not(att(s, n).lock)

  pure def doLock(s: S, n: int): S = setAtt(s, n, att(s, n).with("lock", true))

  pure def canSession(s: S, n: int): bool = mine(s, n) and att(s, n).lock and not(att(s, n).session)

  // A resume copies the source session with COPYFILE_EXCL. A fresh launch writes it empty.
  pure def doSession(s: S, n: int): S = {
    val a = att(s, n)
    val copied = a.source > 0 and hasTask(att(s, a.source))
    setAtt(s, n, a.with("session", true).with("sessionTask", copied))
  }

  pure def canIntent(s: S, n: int): bool =
    mine(s, n) and att(s, n).session and not(att(s, n).intent)

  pure def doIntent(s: S, n: int): S = setAtt(s, n, att(s, n).with("intent", true))

  // The pane starts with the gate shell. It runs nothing until launch-ready exists.
  pure def canPane(s: S, n: int): bool =
    mine(s, n) and att(s, n).intent and not(att(s, n).paneMade)

  pure def doPane(s: S, n: int): S =
    setAtt(s, n, att(s, n).with("paneMade", true).with("pane", PaneGate))

  pure def canManifest(s: S, n: int): bool =
    mine(s, n) and att(s, n).paneMade and not(att(s, n).manifest)

  pure def doManifest(s: S, n: int): S = setAtt(s, n, att(s, n).with("manifest", true))

  // The canonical name passes to the newest attempt. Attempt numbers are never reused, so a
  // new attempt can always take it from an older one.
  pure def canClaim(s: S, n: int): bool = mine(s, n) and att(s, n).manifest and s.name < n

  pure def doClaim(s: S, n: int): S = s.with("name", n)

  // The commit point. After it the gate execs Pi, even if the parent dies right away.
  pure def canRelease(s: S, n: int): bool = and {
    mine(s, n),
    att(s, n).manifest,
    s.name == n,
    not(att(s, n).ready),
  }

  pure def doRelease(s: S, n: int): S = setAtt(s, n, att(s, n).with("ready", true))

  // ---------------------------------------------------------------- First prompt
  // Sent with request id initial:<childId>, by the launcher or, after a parent restart, by
  // the parent that observes the launch. The worker keeps one receipt per request id, so a
  // resend never queues the prompt twice.
  pure def canPrompt(s: S, n: int): bool = and {
    s.up,
    known(s, n),
    att(s, n).rec == RecLaunching,
    not(att(s, n).failing),
    att(s, n).pane == PaneWorker,
    att(s, n).booted,
  }

  pure def doPrompt(s: S, n: int): S = setAtt(s, n, att(s, n).with("queued", true))

  // The manager records `started` once the worker's receipt says the prompt was
  // dispatched, not merely queued. A queued prompt dies with its worker. The receipt is on
  // disk, so a restarted parent can record it even after the worker died.
  pure def canConfirm(s: S, n: int): bool = and {
    s.up,
    known(s, n),
    att(s, n).rec == RecLaunching,
    not(att(s, n).failing),
    att(s, n).dispatched,
  }

  pure def doConfirm(s: S, n: int): S =
    setAtt(s, n, att(s, n).with("started", true).with("rec", RecStarted))

  // ---------------------------------------------------------------- Failure
  // The launch fails: a tmux call or the name claim throws, the worker dies or never gets
  // ready. A restarted parent may also give up on a launch whose worker still runs, so a
  // worker that never gets ready doesn't stay launching forever. A dead one is adopted
  // instead. Before the commit point the launcher writes launch-abort, and the gate exits.
  pure def canFail(s: S, n: int): bool = and {
    s.up,
    known(s, n),
    att(s, n).rec == RecLaunching,
    not(att(s, n).failing),
    att(s, n).epoch == s.epoch or procAlive(att(s, n)),
  }

  pure def doFail(s: S, n: int): S = {
    val a = att(s, n)
    val abort = a.paneMade and not(a.ready)
    setAtt(s, n, a
      .with("failing", true)
      .with("abort", a.abort or abort)
      .with("pane", if (abort and a.pane == PaneGate) PaneDead else a.pane))
  }

  // The failed worker is stopped: asked to exit, then its pane's process group is
  // signalled. The pane's process is known from the manifest. Without one, launch-abort
  // already ended the gate. Only then is the attempt Failed, and what it left behind is
  // decided by its dispatch receipt.
  pure def canStopFailed(s: S, n: int): bool = and {
    s.up,
    known(s, n),
    att(s, n).failing,
    att(s, n).manifest or not(procAlive(att(s, n))),
  }

  pure def doStopFailed(s: S, n: int): S = {
    val a = att(s, n)
    setAtt(s, n, a
      .with("failing", false)
      .with("rec", RecFailed)
      .with("pane", if (procAlive(a)) PaneDead else a.pane)
      .with("started", a.dispatched)
      .with("noEffect", not(a.dispatched)))
  }

  // A restarted parent finds a launch whose launcher died. Its process is gone and its
  // prompt never reached a turn, so it did nothing. Whether a manifest exists doesn't
  // matter.
  pure def canAdopt(s: S, n: int): bool = and {
    s.up,
    known(s, n),
    att(s, n).rec == RecLaunching,
    att(s, n).epoch < s.epoch,
    not(att(s, n).failing),
    not(att(s, n).dispatched),
    not(procAlive(att(s, n))),
  }

  // Recovery fences a gate that may exist before asking tmux.
  pure def doAdopt(s: S, n: int): S = {
    val a = att(s, n)
    setAtt(s, n, a.with("rec", RecFailed).with("noEffect", true).with("abort", a.abort or a.intent))
  }

  // ---------------------------------------------------------------- Processes
  // The parent dies. Gate shells of its unreleased launches see it gone and exit. A
  // released gate still execs Pi. A failure the launcher hadn't saved yet is forgotten,
  // so the next parent decides that launch again from its files and its worker.
  pure def doParentCrash(s: S): S = {
    val atts = s.atts.keys().fold(s.atts, (m, n) => {
      val a = m.get(n)
      val orphanGate = a.epoch == s.epoch and a.pane == PaneGate and not(a.ready)
      m.set(n, a.with("failing", false).with("pane", if (orphanGate) PaneDead else a.pane))
    })
    s.with("up", false).with("atts", atts)
  }

  pure def canGateExec(s: S, n: int): bool = att(s, n).pane == PaneGate and att(s, n).ready

  pure def doGateExec(s: S, n: int): S = setAtt(s, n, att(s, n).with("pane", PaneWorker))

  // The gate gives up after its poll ceiling, about ten minutes. Only the name claim, with
  // its lock wait, can hold a launch that long, so the manifest is already written.
  pure def canGateTimeout(s: S, n: int): bool =
    att(s, n).pane == PaneGate and att(s, n).manifest and not(att(s, n).ready)

  pure def doGateTimeout(s: S, n: int): S = setAtt(s, n, att(s, n).with("pane", PaneDead))

  pure def canBoot(s: S, n: int): bool = att(s, n).pane == PaneWorker and not(att(s, n).booted)

  pure def doBoot(s: S, n: int): S = setAtt(s, n, att(s, n).with("booted", true))

  // The worker takes its queued first prompt into the session and starts the turn.
  pure def canDispatch(s: S, n: int): bool = and {
    att(s, n).pane == PaneWorker,
    att(s, n).queued,
    not(att(s, n).dispatched),
  }

  pure def doDispatch(s: S, n: int): S = {
    val a = att(s, n)
    setAtt(s, n, a.with("dispatched", true).with("deliveries", a.deliveries + 1))
  }

  pure def canWorkerDie(s: S, n: int): bool = att(s, n).pane == PaneWorker

  pure def doWorkerDie(s: S, n: int): S = setAtt(s, n, att(s, n).with("pane", PaneDead))
}
