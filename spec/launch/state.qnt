// Types and the whole state of the worker launch commit protocol, in one record.
//
// One task, up to MAX_ATTEMPT attempts of it, one parent that can crash and restart. Each
// attempt has the manager's durable record, the files of its launch, the process in its
// pane and the durable receipts of its worker.
module state {
  pure val MAX_ATTEMPT = 3
  pure val MAX_EPOCH = 4
  pure val ATTEMPTS: Set[int] = 1.to(MAX_ATTEMPT)

  // The manager's durable record of one attempt.
  //   Launching  the launcher committed to this attempt. Its files may be half written
  //   Started    the worker took its first prompt. The manager tracks it from now on
  //   Failed     the launch ended. `started` or `noEffect` says what it left behind
  type Record = RecLaunching | RecStarted | RecFailed

  // The process in the attempt's pane.
  //   PaneNone    no pane yet
  //   PaneGate    the gate shell, waiting for launch-ready
  //   PaneWorker  the gate exec'd Pi
  //   PaneDead    the process ended. The pane may stay as a dead pane
  type Pane = PaneNone | PaneGate | PaneWorker | PaneDead

  // What the first prompt of an attempt asks for.
  //   PromptTask      the task text
  //   PromptContinue  continue the session copied from an earlier attempt
  type Prompt = PromptTask | PromptContinue

  type Att = {
    // Manager record
    rec: Record,
    epoch: int, // the parent epoch whose launcher made it
    source: int, // 0 for a fresh session, else the attempt whose session it copies
    prompt: Prompt,
    started: bool, // the worker took the first prompt, so it is tracked
    noEffect: bool, // proof that the launch did nothing
    failing: bool, // the launcher failed. Abort is written and the stop is pending
    // Files in the worker directory, in the order the launcher writes them
    lock: bool, // launch.lock, O_EXCL, never reused
    session: bool, // session.jsonl, empty or a copy
    sessionTask: bool, // the copied session already holds the task
    intent: bool, // launch-intent.json
    paneMade: bool, // launch-pane.json, the pane exists
    manifest: bool, // manifest.json
    ready: bool, // launch-ready, the commit point that releases the gate
    abort: bool, // launch-abort
    // Process
    pane: Pane,
    booted: bool, // the worker answers status with readyForPrompts
    // The worker's durable receipts for request id initial:<childId>
    queued: bool, // the prompt is queued in the worker
    dispatched: bool, // the prompt reached the session and a turn started
    deliveries: int, // how often the first prompt was dispatched
  }

  type InitialEvidence =
    | EvidenceDispatched
    | EvidenceNotDispatched
    | EvidenceQueued
    | EvidenceNone
    | EvidenceUndecided

  type RecoveryFacts = {
    currentAttempt: bool,
    exactWorkerEpoch: bool,
    undecidedLaunch: bool,
    dispatchEvidence: InitialEvidence,
    processDead: bool,
  }

  type S = {
    up: bool,
    epoch: int,
    atts: int -> Att,
    name: int, // the attempt the canonical task name record names, 0 for none
    recoveryFacts: RecoveryFacts,
    recoveryDecision: str,
  }

  pure val noAttempt: Att = {
    rec: RecFailed,
    epoch: 0,
    source: 0,
    prompt: PromptTask,
    started: false,
    noEffect: false,
    failing: false,
    lock: false,
    session: false,
    sessionTask: false,
    intent: false,
    paneMade: false,
    manifest: false,
    ready: false,
    abort: false,
    pane: PaneNone,
    booted: false,
    queued: false,
    dispatched: false,
    deliveries: 0,
  }

  pure val noRecoveryFacts: RecoveryFacts = {
    currentAttempt: false,
    exactWorkerEpoch: false,
    undecidedLaunch: false,
    dispatchEvidence: EvidenceUndecided,
    processDead: false,
  }

  pure val initialState: S = {
    up: true,
    epoch: 1,
    atts: Map(),
    name: 0,
    recoveryFacts: noRecoveryFacts,
    recoveryDecision: "retainRecovery",
  }

  // Reads are total, because the simulator evaluates effects even when a guard is false.
  pure def known(s: S, n: int): bool = s.atts.keys().contains(n)

  pure def att(s: S, n: int): Att = if (known(s, n)) s.atts.get(n) else noAttempt

  pure def setAtt(s: S, n: int, a: Att): S = s.with("atts", s.atts.put(n, a))

  pure def latest(s: S): int = s.atts.keys().fold(0, (m, k) => if (k > m) k else m)

  // A process runs in the pane: the gate shell or Pi.
  pure def procAlive(a: Att): bool = a.pane == PaneGate or a.pane == PaneWorker

  // The attempt may still run. A new attempt needs every older one proven stopped.
  pure def live(s: S, n: int): bool =
    known(s, n) and (att(s, n).rec == RecLaunching or procAlive(att(s, n)))

  // The session holds the task: it was copied with it, or the task prompt reached it.
  pure def hasTask(a: Att): bool = a.sessionTask or (a.dispatched and a.prompt == PromptTask)
}
