/** Pure decisions for the background job store completion and removal shell.
 * @typedef {{kind: 'store', phase: string}} State
 * @typedef {{type: 'compare-owner', prior: Record<string, unknown>,
 * current: Record<string, unknown>} |
 * {type: 'claim-probe', prior: boolean, valid: boolean} |
 * {type: 'claim-death-probe', saved: boolean|undefined, ours: boolean} |
 * {type: 'claim-value', value: unknown} |
 * {type: 'claim-validity', prior?: object} |
 * {type: 'claim-session', storedSession?: string, currentSession: string} |
 * {type: 'notified-result', succeeded: boolean, errorCode: string|undefined} |
 * {type: 'compare-verification', current: object, expected: object} |
 * {type: 'intent-admission', intent: boolean, verification: boolean} |
 * {type: 'inspect-intent', cleaned: boolean, sourceExists: boolean} |
 * {type: 'verify-intent', matches: boolean, reapVerified: boolean} |
 * {type: 'verify-snapshot', matches: boolean} |
 * {type: 'rename-source', sourceExists: boolean} |
 * {type: 'delete-tombstones', complete: boolean} |
 * {type: 'legacy-removal-candidate', name: string, isDirectory: boolean,
 * isSymlink: boolean, hasIntent: boolean} |
 * {type: 'remove-tree-failure', code: string|undefined, attempt: number,
 * maxRetries: number}} Event
 */

const OWNER_FIELDS = [
  "hostname",
  "machineId",
  "bootId",
  "pidNamespace",
  "pid",
  "startToken",
  "token",
];

/** @param {object} state @param {object} event */
export function storeStep(state, event) {
  const accept = (phase, effect, value) => ({
    accepted: true,
    state: { ...state, phase },
    effects: effect ? [effect] : [],
    ...(value === undefined ? {} : { value }),
  });
  const reject = (reason) => ({ accepted: false, state, effects: [], reason });

  if (event.type === "intent-admission")
    return accept(
      state.phase,
      !event.intent ? "create-intent" : event.verification ? "verify-intent" : "inspect-intent",
    );
  if (event.type === "claim-probe")
    return accept(state.phase, event.prior && event.valid ? "read-saved-completion" : undefined);
  if (event.type === "claim-death-probe")
    return accept(
      state.phase,
      event.saved !== true && !event.ours ? "probe-owner-death" : undefined,
    );
  if (event.type === "claim-value")
    return accept(state.phase, undefined, !!event.value && typeof event.value === "object");
  if (event.type === "claim-session")
    return accept(state.phase, undefined, event.storedSession === event.currentSession);
  if (event.type === "claim-validity") {
    const prior = event.prior;
    return accept(
      state.phase,
      undefined,
      !prior ||
        (prior.version === 1 &&
          typeof prior.owner?.token === "string" &&
          (prior.sessionFile === undefined || typeof prior.sessionFile === "string")),
    );
  }
  if (["compare-owner", "notified-result"].includes(event.type)) {
    if (event.type === "compare-owner") {
      const same = OWNER_FIELDS.every((field) => event.prior?.[field] === event.current?.[field]);
      return accept(state.phase, undefined, same);
    }
    if (event.type === "notified-result") {
      if (event.succeeded) return accept("marked", undefined, true);
      if (event.errorCode === "EEXIST") return accept("marked", undefined, false);
      if (event.errorCode === "ENOENT") return accept("missing", undefined, undefined);
      return reject("unexpected notification error");
    }
  }

  if (
    [
      "compare-verification",
      "inspect-intent",
      "verify-intent",
      "verify-snapshot",
      "rename-source",
      "delete-tombstones",
      "legacy-removal-candidate",
      "remove-tree-failure",
    ].includes(event.type)
  ) {
    if (event.type === "compare-verification") {
      const matches =
        JSON.stringify(event.current.metadata) === JSON.stringify(event.expected.metadata) &&
        JSON.stringify(event.current.launch) === JSON.stringify(event.expected.launch) &&
        JSON.stringify(event.current.result) === JSON.stringify(event.expected.result);
      return accept(state.phase, undefined, matches);
    }
    if (event.type === "inspect-intent") {
      if (event.cleaned && !event.sourceExists) return accept("done", "remove-intent");
      if (event.cleaned) return accept("reset", "remove-intent");
      return accept("continuing");
    }
    if (event.type === "verify-intent") {
      if (!event.matches) return accept("reset", "remove-intent");
      if (!event.reapVerified) return accept("continuing", "upgrade-intent");
      return accept("continuing");
    }
    if (event.type === "verify-snapshot") {
      if (!event.matches) return reject("verification changed");
      return accept("continuing", "write-intent");
    }
    if (event.type === "rename-source") {
      return accept("renamed", event.sourceExists ? "rename-source" : undefined);
    }
    if (event.type === "delete-tombstones") {
      return event.complete ? accept("deleted", "remove-intent") : accept("retry", "retain-intent");
    }
    if (event.type === "legacy-removal-candidate") {
      const match = /^(job-[0-9a-f]{24})\.removing-[0-9]+(?:-[a-f0-9]{16})?$/.exec(event.name);
      if (!match || !event.isDirectory || event.isSymlink || event.hasIntent)
        return accept("skipped");
      return accept("legacy-candidate", "remove-legacy", match[1]);
    }
    if (event.type === "remove-tree-failure") {
      if (event.code === "ENOENT") return accept("removed");
      if (event.code === "ENOTEMPTY" || event.code === "EBUSY")
        return event.attempt >= event.maxRetries
          ? accept("incomplete", "stop-retries")
          : accept("retry", "retry-remove");
      return reject("remove failed");
    }
  }
  return reject("invalid store event");
}
