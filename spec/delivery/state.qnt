// The state of message delivery between a coordinator, its worker and its own parent.
//
// Two pieces share one record.
//
//   The quiet-state hub of the coordinator session (shared/quiet-state.ts). Producers hand it
//   wakes. It keeps a receipt per wake in the session log, sends wake messages through Pi, and
//   learns that a message arrived only when Pi persists it.
//
//   The guidance brokers (subagent/guidance.ts). The worker asks its coordinator C over a socket
//   and waits. C answers, or escalates to its own parent R. Every record has a revision.
//
// The session log is a tree. The model keeps two branches, X and Y, that fork at the start.
// Appends go to the current branch. Everything else in the log is durable. Pi's queue of sent
// but not yet persisted messages, the agent's idle flag and every live socket are not.
module state {
  // ---------------------------------------------------------------- Bounds
  // c1  a subagent completion. It waits until the agent is idle
  // n1  a notice from an RPC child that asks for a decision (notify_parent requires_guidance)
  // g1  the guidance wake for broker request r1
  pure val WAKES = Set("c1", "n1", "g1")
  pure val GUIDANCE_WAKES = Set("g1", "n1")
  pure val BRANCHES = Set("X", "Y")
  // r1 asks for guidance. r2 is a human question, which C forwards to R on its own.
  pure val REQUESTS = Set("r1", "r2")
  // u1 is R's record for an escalation of r1. u2 is R's record for the forwarded r2.
  pure val UPSTREAM = Set("u1", "u2")
  pure val REPLY_IDS = Set("a", "b")
  pure val MAX_EPOCH = 3
  pure val MAX_TOKEN = 4
  // The hub resends a guidance wake Pi never persisted at most this often per wake (#660).
  pure val MAX_REDELIVERIES = 3

  pure def isHuman(r: str): bool = r == "r2"
  pure def upOf(r: str): str = if (r == "r1") "u1" else "u2"
  pure def requestOf(u: str): str = if (u == "u1") "r1" else "r2"
  pure def otherBranch(b: str): str = if (b == "X") "Y" else "X"

  // ---------------------------------------------------------------- Session log
  //   Queued       the hub owns the wake and will send it
  //   Dispatching  the hub handed the message to Pi. Pi has not persisted it yet
  //   Delivered    the persisted message carries the wake
  //   Consumed     the wake is no longer needed. A tool read the result or the request ended
  type Receipt = RNone | RQueued | RDispatching | RDelivered | RConsumed

  type Body =
    // A harness-state-receipt entry.
    | EReceipt({ key: str, st: Receipt })
    // A persisted harness-state wake message and the wakes it carries.
    | EMessage(Set[str])
    // The harness-child-notification entry that notify_parent writes.
    | ENotice(str)

  type Entry = { branch: str, body: Body }

  // ---------------------------------------------------------------- Guidance records
  type Status = RecNone | Pending | Answered | Cancelled | Unavailable

  type GRec = {
    status: Status,
    // Every terminal transition raises it. Replies name the revision they answer.
    rev: int,
    // The reply ID of the receipt. "fwd" for an answer that came down from R.
    reply: str,
    // The owner epoch that took the request. Only the current epoch has live waiters.
    epoch: int,
    // The record links an escalation that is in flight.
    fwd: bool,
  }

  // What the waiting worker sees.
  type Wait = WNone | Waiting | GotAnswer(str) | GotError

  // ---------------------------------------------------------------- Whole state
  type S = {
    // The coordinator's Pi process. A crash sets it false. Restart and reload raise the epoch.
    up: bool,
    epoch: int,
    // The agent is not running a turn.
    idle: bool,
    cur: str,
    // A wake hold. A Goal coordinator holds wakes while its Goal is inactive.
    held: bool,
    log: List[Entry],
    // The wakes in the message Pi accepted but has not persisted. Lost in a crash.
    inPi: Set[str],
    // Wakes the hub accepted. Each must end Delivered or Consumed.
    offered: Set[str],
    // How often the hub resent each wake that Pi lost. A restart starts a new hub at zero.
    redelivered: str -> int,
    noticeSent: bool,
    // Broker C's records, R's records, and the worker's view of each request.
    recs: str -> GRec,
    ups: str -> GRec,
    waits: str -> Wait,
    // The worker's task attempt. A replacement binds attempt 2 and ends attempt 1.
    attempt: int,
    // Tokens C accepts for the attempt 1 worker.
    tokens: Set[int],
    issued: int,
    tokEpoch: int -> int,
    // The last token a rebind issued, and the epoch it belongs to.
    lastTok: int,
    // The worker's binding: its token and the owner epoch it names.
    wtok: int,
    wepoch: int,
    // Rebind calls on their way to the worker.
    rebinds: Set[int],
    // "ok" or "refused", for calls that can be refused.
    out: str,
  }

  // The arguments of the last move, so a trace names what each move acted on.
  type Arg = { r: str, id: str, u: str, t: int }

  pure val noArg: Arg = { r: "", id: "", u: "", t: 0 }

  pure val noRec: GRec = { status: RecNone, rev: 0, reply: "", epoch: 0, fwd: false }

  pure val initialState: S = {
    up: true,
    epoch: 1,
    idle: true,
    cur: "X",
    held: false,
    log: List(),
    inPi: Set(),
    offered: Set(),
    redelivered: WAKES.mapBy(_ => 0),
    noticeSent: false,
    recs: REQUESTS.mapBy(_ => noRec),
    ups: UPSTREAM.mapBy(_ => noRec),
    waits: REQUESTS.mapBy(_ => WNone),
    attempt: 1,
    tokens: Set(1),
    issued: 1,
    tokEpoch: 1.to(MAX_TOKEN).mapBy(t => if (t == 1) 1 else 0),
    lastTok: 1,
    wtok: 1,
    wepoch: 1,
    rebinds: Set(),
    out: "ok",
  }

  // ---------------------------------------------------------------- Reading the log
  // The hub reads the whole session, every branch. A wake settled on one branch stays
  // settled on every other.
  pure def lastReceipt(s: S, k: str): Receipt = s.log.foldl(RNone, (acc, e) => match e.body {
    | EReceipt(x) => if (x.key == k) x.st else acc
    | EMessage(_) => acc
    | ENotice(_) => acc
  })

  pure def receiptCount(s: S, k: str, st: Receipt): int =
    s.log.foldl(0, (n, e) => match e.body {
      | EReceipt(x) => if (x.key == k and x.st == st) n + 1 else n
      | EMessage(_) => n
      | ENotice(_) => n
    })

  pure def messageCount(s: S, k: str): int = s.log.foldl(0, (n, e) => match e.body {
    | EReceipt(_) => n
    | EMessage(ks) => if (ks.contains(k)) n + 1 else n
    | ENotice(_) => n
  })

  // How often the agent was or will be woken with this wake.
  pure def wakes(s: S, k: str): int = messageCount(s, k) + (if (s.inPi.contains(k)) 1 else 0)

  pure def settled(st: Receipt): bool = st == RDelivered or st == RConsumed

  pure def open(st: Receipt): bool = st == RQueued or st == RDispatching

  // A settled receipt is followed by another receipt that reopens the wake.
  pure def reopened(s: S, k: str): bool =
    s.log.foldl((false, false), (acc, e) => match e.body {
      | EReceipt(x) =>
        if (x.key != k) acc
        else if (settled(x.st)) (true, acc._2)
        else (acc._1, acc._2 or (acc._1 and open(x.st)))
      | EMessage(_) => acc
      | ENotice(_) => acc
    })._2

  pure def addEntry(s: S, b: Body): S =
    s.with("log", s.log.append({ branch: s.cur, body: b }))

  pure def addReceipt(s: S, k: str, st: Receipt): S = addEntry(s, EReceipt({ key: k, st: st }))

  // ---------------------------------------------------------------- Guidance helpers
  pure def rec(s: S, r: str): GRec = s.recs.get(r)

  pure def upRec(s: S, u: str): GRec = s.ups.get(u)

  pure def setRec(s: S, r: str, x: GRec): S = s.with("recs", s.recs.set(r, x))

  pure def setUp(s: S, u: str, x: GRec): S = s.with("ups", s.ups.set(u, x))

  pure def setWait(s: S, r: str, w: Wait): S = s.with("waits", s.waits.set(r, w))

  pure def waiting(s: S, r: str): bool = s.waits.get(r) == Waiting

  // A record C can still answer: pending in this epoch, with its worker on the socket.
  pure def live(s: S, r: str): bool = and {
    s.up,
    rec(s, r).status == Pending,
    rec(s, r).epoch == s.epoch,
    waiting(s, r),
  }

  // End a pending record with a terminal status.
  pure def endRec(x: GRec, st: Status): GRec =
    if (x.status == Pending) x.with("status", st).with("rev", x.rev + 1) else x

  pure def tokenValid(s: S): bool = s.tokens.contains(s.wtok) and s.wepoch == s.epoch

  // ---------------------------------------------------------------- Keeping the hub in step
  // The hub follows the broker. A live request has a wake. The wake of a request that ended
  // is consumed. The real hub does this on every schedule, so the model does it after every
  // move.
  pure def norm(s: S): S =
    if (not(s.up)) s
    else {
      val st = lastReceipt(s, "g1")
      if (live(s, "r1") and st == RNone)
        addReceipt(s, "g1", RQueued).with("offered", s.offered.union(Set("g1")))
      else if (not(live(s, "r1")) and open(st)) addReceipt(s, "g1", RConsumed)
      else s
    }
}
