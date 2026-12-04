// The recovery procedure, as a pure function.
//
// This is what a restarted parent, or one shutting down, does with every launch it finds:
// record a dispatched first prompt as started, stop a failed launch, decide a launch whose
// launcher died, and give up on a launch whose worker never took its prompt. Gate shells of
// a dead parent exit on their own, which the crash already did. It uses only the guarded
// moves, so it can't break a rule they enforce.
//
// The model checks that this procedure, started from ANY reachable state, ends in a state
// where every attempt is decided and the task can go on: a worker runs it, or a new
// attempt can start with the right session and prompt.
module recovery {
  import state.* from "./state"
  import launch.* from "./launch"

  pure def stepAttempt(x: S, n: int): S =
    if (canStopFailed(x, n)) doStopFailed(x, n)
    else if (canConfirm(x, n)) doConfirm(x, n)
    else if (canAdopt(x, n)) doAdopt(x, n)
    else if (canFail(x, n)) doFail(x, n)
    else x

  pure def recoverStep(x0: S): S = {
    val x1 = if (not(x0.up)) x0.with("up", true).with("epoch", x0.epoch + 1) else x0
    ATTEMPTS.fold(x1, (x, n) => stepAttempt(x, n))
  }

  pure val RECOVERY_ROUNDS = 4

  pure def recover(x: S): S = 1.to(RECOVERY_ROUNDS).fold(x, (acc, _) => recoverStep(acc))

  // Every attempt is decided, nothing is half launched, and the task can go on.
  pure def clean(x: S): bool = and {
    x.up,
    ATTEMPTS.forall(n => att(x, n).rec != RecLaunching and not(att(x, n).failing)),
    ATTEMPTS.forall(n => att(x, n).pane != PaneGate),
    ATTEMPTS.forall(n =>
      known(x, n) and att(x, n).rec == RecFailed implies att(x, n).started or att(x, n).noEffect),
    or {
      latest(x) == MAX_ATTEMPT,
      canBegin(x),
      att(x, latest(x)).rec == RecStarted and att(x, latest(x)).pane == PaneWorker,
    },
  }
}
