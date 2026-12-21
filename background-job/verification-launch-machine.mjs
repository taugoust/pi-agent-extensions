/** Lifecycle facts for an authenticated verification start. */
export function verificationLaunchStep(state, event) {
  const next = { ...state };
  switch (event.type) {
    case "begin":
      if (state.launching) return { rejected: "verification start already launching" };
      next.launching = true;
      return { state: next };
    case "abort":
    case "timeout":
      // Cancellation is only a request. The executor may still publish before it settles.
      return { state: next };
    case "returned":
    case "threw":
      if (!state.launching) return { rejected: "verification start is not launching" };
      next.launching = false;
      return { state: next };
    case "resolve":
      if (event.jobId) return { state: next, jobId: event.jobId };
      return { state: next, jobId: state.launching ? undefined : null };
    default:
      return { rejected: "unknown verification launch event" };
  }
}
