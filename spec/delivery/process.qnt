// Crashes, restarts and reloads of the coordinator's Pi process.
//
//   crash    the process dies. Pi's queue and every socket die with it. The journal keeps
//            pending records, and R sees C's upstream socket close
//   restart  a new process. The broker turns old pending records unavailable and the hub
//            requeues what Pi never persisted
//   reload   the extensions reload inside the same process. Pi's queue survives. The broker
//            closes, so its waiters get an error and R gets a cancel frame
module process {
  import state.* from "./state"
  import hub.* from "./hub"

  // The epoch bound limits crashes and reloads, so a run never ends stuck down.
  pure def canCrash(s: S): bool = s.up and s.epoch < MAX_EPOCH

  pure def doCrash(s: S): S = {
    val waitsAfter = REQUESTS.mapBy(r => if (s.waits.get(r) == Waiting) GotError
      else s.waits.get(r))
    val upsAfter = UPSTREAM.mapBy(u => endRec(upRec(s, u), Unavailable))
    s.with("up", false)
      .with("idle", true)
      .with("inPi", Set())
      .with("waits", waitsAfter)
      .with("ups", upsAfter)
      .with("tokens", Set())
      .with("out", "ok")
  }

  // The new owner can't recover an old waiter, so its records become unavailable.
  pure def failPending(s: S): S =
    s.with("recs", REQUESTS.mapBy(r => endRec(rec(s, r), Unavailable)))

  pure def canRestart(s: S): bool = not(s.up)

  pure def doRestart(s: S): S = {
    val started = s.with("up", true).with("epoch", s.epoch + 1)
      .with("redelivered", WAKES.mapBy(_ => 0))
    requeueLost(failPending(started)).with("out", "ok")
  }

  pure def canReload(s: S): bool = s.up and s.epoch < MAX_EPOCH

  pure def doReload(s: S): S = {
    val waitsAfter = REQUESTS.mapBy(r => if (s.waits.get(r) == Waiting) GotError
      else s.waits.get(r))
    val upsAfter = UPSTREAM.mapBy(u => endRec(upRec(s, u), Cancelled))
    failPending(s)
      .with("epoch", s.epoch + 1)
      .with("waits", waitsAfter)
      .with("ups", upsAfter)
      .with("tokens", Set())
      .with("out", "ok")
  }
}
