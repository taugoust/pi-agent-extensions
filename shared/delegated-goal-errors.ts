const noEffectBrand = Symbol.for("taugoust/pi-agent-extensions/delegated-goal-no-effect");

/** Executor failure certified to have occurred before any child execution started. */
export class DelegatedGoalNoEffectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DelegatedGoalNoEffectError";
    Object.defineProperty(this, noEffectBrand, { value: true });
  }
}

/** Recognizes certified failures across independently loaded extension entrypoints. */
export function isDelegatedGoalNoEffectError(error: unknown): error is DelegatedGoalNoEffectError {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as Record<symbol, unknown>)[noEffectBrand] === true
  );
}
