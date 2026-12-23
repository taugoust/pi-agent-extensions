const noEffectBrand = Symbol.for("taugoust/pi-agent-extensions/delegated-goal-no-effect");
const launchFailureBrand = Symbol.for("taugoust/pi-agent-extensions/delegated-goal-launch-failure");

export type DelegatedGoalLaunchIdentity = {
  taskId: string;
  childId: string;
  jobId: string;
  attempt: number;
  model?: string;
  backend?: "native" | "pi-auto";
  piAutoWorkerBin?: string;
  repos?: string[];
};

/** A launch failed after the exact child attempt was created. */
export class DelegatedGoalLaunchFailure extends Error {
  readonly child: DelegatedGoalLaunchIdentity;

  constructor(message: string, child: DelegatedGoalLaunchIdentity, options?: ErrorOptions) {
    super(message, options);
    this.name = "DelegatedGoalLaunchFailure";
    this.child = structuredClone(child);
    Object.defineProperty(this, launchFailureBrand, { value: true });
  }
}

export function isDelegatedGoalLaunchFailure(error: unknown): error is DelegatedGoalLaunchFailure {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as Record<symbol, unknown>)[launchFailureBrand] === true
  );
}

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
