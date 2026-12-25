import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type WakeAdmission = {
  check(signal: AbortSignal, origin: "notification" | "autonomous"): Promise<"continue" | "cancel">;
};
const KEY = "__paeIdleAdmissionBySessionV1";
function registry(): Map<string, WakeAdmission> {
  return ((globalThis as any)[KEY] ??= new Map());
}
export function installWakeAdmission(session: string, service: WakeAdmission): () => void {
  registry().set(session, service);
  return () => {
    if (registry().get(session) === service) registry().delete(session);
  };
}
/** A wake that could not be admitted. `keys` names the pending updates it covered. */
export type WakeAdmissionFailure = { cause: string; keys: string[] };
const FAILURE_KEY = "__paeWakeAdmissionFailureBySessionV1";
function failureListeners(): Map<string, (failure: WakeAdmissionFailure) => void> {
  return ((globalThis as any)[FAILURE_KEY] ??= new Map());
}
/** A worker forwards admission failures to its parent, so a blocked wake never goes unseen. */
export function onWakeAdmissionFailure(
  session: string,
  listener: (failure: WakeAdmissionFailure) => void,
): () => void {
  failureListeners().set(session, listener);
  return () => {
    if (failureListeners().get(session) === listener) failureListeners().delete(session);
  };
}
export function reportWakeAdmissionFailure(session: string, failure: WakeAdmissionFailure): void {
  try {
    failureListeners().get(session)?.(failure);
  } catch {
    /* The local diagnostic still records the failure. */
  }
}
/** Absence means the optional extension is disabled, not that a disconnected
 * user/parent approved: a loaded extension installs a service before readiness. */
export async function admitHarnessWake(
  ctx: ExtensionContext,
  signal: AbortSignal,
  trustedAutonomous = false,
): Promise<"continue" | "cancel"> {
  if (signal.aborted) return "cancel";
  const service = registry().get(ctx.sessionManager.getSessionId());
  return service
    ? service.check(signal, trustedAutonomous ? "autonomous" : "notification")
    : "continue";
}
