/** Pure authorization, approval, deduplication and cwd policy for adopted jobs.
 * The shell supplies process, pane, filesystem and resolved-path observations.
 * @typedef {{status: 'empty' | 'checking' | 'approved' | 'deduplicating' | 'done',
 * [key: string]: any}} AdoptionState
 * @typedef {{type: 'request', kind: 'process' | 'pane', request: any, linux?: boolean,
 * gated?: boolean, hasLogPath?: boolean} |
 * {type: 'process-log-authorization' | 'pane-log-authorization', authorized: boolean,
 * reason?: string} |
 * {type: 'process-paths', processWithin: boolean, logWithin: boolean} |
 * {type: 'process-facts', ownerUid: number, currentUid?: number, supervised: boolean,
 * logStat?: {uid: number, regular: boolean}} |
 * {type: 'process-reuse', records: any[], currentPid: number, startToken: string,
 * logPath: string} |
 * {type: 'process-approval-refused', reason?: string} |
 * {type: 'process-approval-identity', originalToken: string, firstToken: string} |
 * {type: 'process-approved', currentToken: string, approvedSubject: Record<string, unknown>,
 * logPath: string} |
 * {type: 'process-deduplication', records: any[], startToken: string, logPath: string} |
 * {type: 'process-cwd', within: boolean, expectedToken: string, currentToken: string} |
 * {type: 'pane-host', currentPaneId?: string, currentSocket?: string, paneSocket: string} |
 * {type: 'pane-controller', piPid?: number, piPidToken?: string} |
 * {type: 'pane-owner-probe', owner?: string, controlToken?: string, currentPid: number} |
 * {type: 'pane-owner-result', ownerProcessToken?: string} |
 * {type: 'pane-authorization', gated: boolean,
 * records: any[], paneIdentity: any, paneDead: boolean,
 * currentPid: number} |
 * {type: 'pane-job-owner', currentJob?: {pid: number, token: string}} |
 * {type: 'pane-approval-cwd', within: boolean} |
 * {type: 'pane-approval-refused', reason?: string} |
 * {type: 'pane-approval-job', job?: {pid: number, token: string}} |
 * {type: 'pane-recheck', approvedPane: any, currentPane: any, paneDead: boolean} |
 * {type: 'pane-job-rechecked', approvedJob?: {pid: number, token: string},
 * firstJob?: {pid: number, token: string}} |
 * {type: 'pane-approved', currentPane: any, currentJob?: {pid: number, token: string},
 * approvedSubject: Record<string, unknown>} |
 * {type: 'pane-deduplication', records: any[], excludeCompleted: boolean, paneIdentity: any,
 * paneDead: boolean, defaultSocket: string, lockedSessions: string[]} |
 * {type: 'pane-update-record', current: any} |
 * {type: 'pane-lock-candidate', metadata: any, launch?: any, paneIdentity: any,
 * defaultSocket: string} |
 * {type: 'pane-cwd', within: boolean} |
 * {type: 'pane-log-path', within: boolean} |
 * {type: 'pane-log-facts', uid: number, currentUid?: number, regular: boolean} |
 * {type: 'pane-owner', lockedSessions: string[], currentPid: number,
 * liveOwnerToken?: string}} AdoptionEvent
 */
import { createHash } from "node:crypto";

const reject = (reason, errorKind) => ({ rejected: reason, errorKind });
const accept = (state, effect, extra = {}) => {
  state.awaiting = effect;
  return { state, effect, ...extra };
};
const byteLength = (value) => new TextEncoder().encode(value).length;
const startTicks = (token) => /^linux-proc:([0-9]+)$/.exec(token ?? "")?.[1];

function samePane(expected, actual, dead = false) {
  if (!expected || !actual) return false;
  if (
    expected.windowId === undefined &&
    expected.sessionId !== undefined &&
    expected.sessionId !== actual.sessionId
  )
    return false;
  if (expected.windowId !== undefined && expected.windowId !== actual.windowId) return false;
  for (const key of ["socket", "serverPid", "serverToken", "paneId", "panePid", "created"])
    if (expected[key] !== actual[key]) return false;
  if (!dead && expected.paneToken !== undefined && expected.paneToken !== actual.paneToken)
    return false;
  if (expected.controlToken !== undefined && expected.controlToken !== actual.controlToken)
    return false;
  return true;
}

function matchesProcess(record, identity, startToken, logPath, mode) {
  const metadata = record?.metadata;
  return (
    (mode !== "owned-live" || (!record?.result && metadata?.ownerPid === identity.currentPid)) &&
    metadata?.sessionId === identity.sessionId &&
    metadata?.childId === identity.childId &&
    metadata?.observed?.pid === identity.pid &&
    metadata?.observed?.startToken === startToken &&
    metadata?.observed?.logPath === logPath
  );
}

function approvedSubjectMismatch(approved, expected) {
  if (!approved) return Object.keys(expected)[0];
  return Object.entries(expected).find(([key, value]) => approved[key] !== value)?.[0];
}

/** @param {AdoptionState} state @param {AdoptionEvent} event */
export function adoptionStep(state, event) {
  const next = { ...state };
  if (event.type === "request") {
    if (state.status !== "empty") return reject("adoption already started");
    const request = event.request ?? {};
    if (event.kind !== "process" && event.kind !== "pane") return reject("unknown adoption kind");
    if (
      event.kind === "process" &&
      (!event.linux || !Number.isSafeInteger(request.pid) || request.pid < 1)
    )
      return reject("adopt requires a Linux process identity");
    if (
      event.kind === "pane" &&
      (!request.sessionId ||
        byteLength(request.sessionId) > 512 ||
        (request.name !== undefined && (!request.name.trim() || byteLength(request.name) > 80)))
    )
      return reject("Invalid pane adoption owner/name");
    Object.assign(next, { kind: event.kind, identity: request, status: "checking" });
    next.gated = !!event.gated;
    next.hasLogPath = !!event.hasLogPath;
    if (event.kind === "process" && event.gated) return accept(next, "authorize-process-log");
    return accept(next, event.kind === "process" ? "check-process" : "check-pane");
  }
  if (state.status === "empty" || state.status === "done") return reject("adoption is not active");

  if (event.type === "process-log-authorization") {
    if (state.kind !== "process" || state.awaiting !== "authorize-process-log")
      return reject("unexpected process log authorization");
    if (!event.authorized) return reject(event.reason || "supervised log path was not authorized");
    return accept(next, "check-process");
  }
  if (event.type === "pane-log-authorization") {
    if (
      state.kind !== "pane" ||
      state.awaiting !== "authorize-pane-log" ||
      !state.gated ||
      !state.hasLogPath
    )
      return reject("unexpected pane log authorization");
    if (!event.authorized) return reject(event.reason || "supervised log path was not authorized");
    return accept(next, "check-pane-availability");
  }
  if (event.type === "process-paths") {
    if (
      state.kind !== "process" ||
      state.status !== "checking" ||
      state.awaiting !== "check-process"
    )
      return reject("unexpected process paths");
    if (!event.processWithin || !event.logWithin)
      return reject("Adopted process and log must be within the delegated cwd");
    return accept(next, "check-process-owner");
  }
  if (event.type === "process-facts") {
    if (
      state.kind !== "process" ||
      state.status !== "checking" ||
      state.awaiting !== "check-process-owner"
    )
      return reject("unexpected process facts");
    if (
      event.ownerUid !== event.currentUid ||
      (!event.supervised &&
        (!event.logStat || event.logStat.uid !== event.currentUid || !event.logStat.regular))
    )
      return reject("Adoption requires same-user process and regular log");
    return accept(next, event.supervised ? "check-process-reuse" : "deduplicate-process");
  }
  if (event.type === "process-reuse") {
    if (
      state.kind !== "process" ||
      state.status !== "checking" ||
      state.awaiting !== "check-process-reuse"
    )
      return reject("unexpected process reuse facts");
    const record = (event.records ?? []).find((item) =>
      matchesProcess(
        item,
        { ...state.identity, currentPid: event.currentPid },
        event.startToken,
        event.logPath,
        "owned-live",
      ),
    );
    if (record) {
      next.status = "done";
      return accept(next, "return-existing", { record });
    }
    return accept(next, "approve-process");
  }
  if (event.type === "process-approval-refused") {
    if (
      state.kind !== "process" ||
      state.status !== "checking" ||
      state.awaiting !== "approve-process"
    )
      return reject("unexpected process approval refusal");
    return reject(event.reason || "process approval refused");
  }
  if (event.type === "process-approval-identity") {
    if (
      state.kind !== "process" ||
      state.status !== "checking" ||
      state.awaiting !== "approve-process"
    )
      return reject("unexpected process approval identity");
    if (event.firstToken !== event.originalToken)
      return reject("Process identity changed during adoption");
    return accept(next, "probe-process-approved-subject");
  }
  if (event.type === "process-approved") {
    if (
      state.kind !== "process" ||
      state.status !== "checking" ||
      state.awaiting !== "probe-process-approved-subject"
    )
      return reject("unexpected process approval");
    const expected = {
      pid: String(state.identity.pid),
      start_token: startTicks(event.currentToken),
      log_path: event.logPath,
    };
    const mismatch = approvedSubjectMismatch(event.approvedSubject, expected);
    if (mismatch)
      return reject(
        `The process changed after approval (${mismatch}). Adopt it again to ask for a new ` +
          "approval",
      );
    next.status = "approved";
    return accept(next, "open-process-log");
  }
  if (event.type === "pane-host") {
    if (state.kind !== "pane" || state.status !== "checking" || state.awaiting !== "check-pane")
      return reject("unexpected pane host fact");
    if (event.currentPaneId === state.identity.paneId && event.currentSocket === event.paneSocket)
      return reject("Cannot adopt the pane hosting this Pi session");
    next.resumeAfterAvailability =
      state.gated && state.hasLogPath ? "authorize-pane-log" : "check-pane-availability";
    return accept(next, "check-pane-controller");
  }
  if (event.type === "pane-controller") {
    if (state.kind !== "pane" || state.awaiting !== "check-pane-controller")
      return reject("unexpected pane controller facts");
    if (event.piPid && event.piPidToken)
      return reject("Cannot adopt a pane hosting a live Pi controller");
    return accept(next, "check-pane-owner");
  }
  if (event.type === "pane-owner-probe") {
    if (state.kind !== "pane" || state.awaiting !== "check-pane-owner")
      return reject("unexpected pane owner facts");
    if (!event.owner) {
      if (event.controlToken) return reject("Pane management metadata is incomplete");
      return accept(next, state.resumeAfterAvailability);
    }
    const match = /^([0-9]+):([a-f0-9]{64})$/.exec(event.owner);
    if (!match) return reject("Pane has an unrecognized management owner");
    const ownerPid = Number(match[1]);
    if (ownerPid === event.currentPid) return accept(next, state.resumeAfterAvailability);
    next.paneOwnerHash = match[2];
    return accept(next, "probe-pane-owner", { ownerPid });
  }
  if (event.type === "pane-owner-result") {
    if (state.kind !== "pane" || state.awaiting !== "probe-pane-owner")
      return reject("unexpected pane owner process fact");
    if (
      event.ownerProcessToken &&
      createHash("sha256").update(event.ownerProcessToken).digest("hex") === state.paneOwnerHash
    )
      return reject("Pane is managed by another live Pi process. It was not interrupted");
    return accept(next, state.resumeAfterAvailability);
  }
  if (event.type === "pane-authorization") {
    if (
      state.kind !== "pane" ||
      state.status !== "checking" ||
      state.awaiting !== "check-pane-availability"
    )
      return reject("unexpected pane authorization facts");
    const ownerRecord = (event.records ?? []).find(
      (record) =>
        !record.result &&
        record.metadata?.pane?.socket === event.paneIdentity?.socket &&
        record.metadata?.pane?.paneId === event.paneIdentity?.paneId,
    );
    const metadata = ownerRecord?.metadata;
    const pane = metadata?.pane;
    const ownsBase =
      !!pane &&
      metadata.sessionId === state.identity.sessionId &&
      metadata.ownerPid === event.currentPid &&
      metadata.childId === state.identity.childId &&
      samePane(pane, event.paneIdentity, event.paneDead);
    next.ownerRecord = ownerRecord;
    next.gated = event.gated;
    next.ownsBase = ownsBase;
    if (event.gated && ownsBase && pane.job) return accept(next, "probe-pane-owned-job");
    next.needsApproval = event.gated && !ownsBase;
    return accept(next, next.needsApproval ? "check-pane-approval-cwd" : "deduplicate-pane");
  }
  if (event.type === "pane-job-owner") {
    if (state.kind !== "pane" || state.awaiting !== "probe-pane-owned-job" || !state.ownerRecord)
      return reject("unexpected pane ownership job fact");
    const job = state.ownerRecord.metadata.pane.job;
    const ownsPane = event.currentJob?.pid === job.pid && event.currentJob?.token === job.token;
    next.needsApproval = state.gated && !ownsPane;
    return accept(next, next.needsApproval ? "check-pane-approval-cwd" : "deduplicate-pane");
  }
  if (event.type === "pane-approval-cwd") {
    if (
      state.kind !== "pane" ||
      state.status !== "checking" ||
      !state.needsApproval ||
      state.awaiting !== "check-pane-approval-cwd"
    )
      return reject("unexpected pane approval cwd fact");
    if (!event.within) return reject("Pane and optional log must be within the delegated cwd");
    return accept(next, "approve-pane");
  }
  if (event.type === "pane-approval-job") {
    if (state.kind !== "pane" || state.awaiting !== "approve-pane")
      return reject("unexpected approval job fact");
    if (!event.job) return reject("The pane has no foreground job to adopt");
    next.approvalJob = event.job;
    return accept(next, "approve-pane");
  }
  if (event.type === "pane-approval-refused") {
    if (
      state.kind !== "pane" ||
      state.status !== "checking" ||
      !state.needsApproval ||
      state.awaiting !== "approve-pane"
    )
      return reject("unexpected pane approval refusal");
    return reject(event.reason || "pane approval refused");
  }
  if (event.type === "pane-recheck") {
    if (
      state.kind !== "pane" ||
      state.status !== "checking" ||
      !state.needsApproval ||
      state.awaiting !== "approve-pane"
    )
      return reject("unexpected pane approval identity");
    if (!samePane(event.approvedPane, event.currentPane, event.paneDead))
      return reject(
        "Saved tmux server/pane identity changed. Refusing to target replacement work.",
      );
    if (!event.paneDead && !event.currentPane?.paneToken)
      return reject("Pane process identity changed after approval");
    next.currentPane = event.currentPane;
    next.paneDead = event.paneDead;
    return accept(next, "probe-approved-pane-job");
  }
  if (event.type === "pane-job-rechecked") {
    if (state.kind !== "pane" || state.awaiting !== "probe-approved-pane-job")
      return reject("unexpected approved pane job fact");
    if (
      event.approvedJob &&
      (event.firstJob?.pid !== event.approvedJob.pid ||
        event.firstJob?.token !== event.approvedJob.token)
    )
      return reject("Foreground job identity changed after approval");
    next.approvedJob = event.approvedJob;
    return accept(next, "probe-approved-pane-subject");
  }
  if (event.type === "pane-approved") {
    if (
      state.kind !== "pane" ||
      state.status !== "checking" ||
      !state.needsApproval ||
      state.awaiting !== "probe-approved-pane-subject"
    )
      return reject("unexpected pane approval");
    const expected = {
      tmux_socket: event.currentPane?.socket,
      pane_id: event.currentPane?.paneId,
      pane_start: startTicks(event.currentPane?.paneToken),
      pid: String(event.currentJob?.pid ?? ""),
      start_token: startTicks(event.currentJob?.token),
    };
    const mismatch = approvedSubjectMismatch(event.approvedSubject, expected);
    if (mismatch)
      return reject(
        `The pane changed after approval (${mismatch}). Adopt it again to ask for a new approval`,
      );
    next.status = "approved";
    next.resumeAfterAvailability = "deduplicate-pane";
    return accept(next, "check-pane-controller");
  }
  if (event.type === "process-deduplication") {
    if (
      state.kind !== "process" ||
      !["checking", "approved", "deduplicating"].includes(state.status) ||
      !["deduplicate-process", "open-process-log"].includes(state.awaiting)
    )
      return reject("unexpected process deduplication");
    const record = (event.records ?? []).find((item) =>
      matchesProcess(item, state.identity, event.startToken, event.logPath, "session-identity"),
    );
    if (record) {
      next.status = "done";
      return accept(next, "return-existing", { record });
    }
    next.status = "deduplicating";
    return accept(next, "create-process");
  }
  if (event.type === "pane-lock-candidate") {
    if (state.kind !== "pane" || state.awaiting !== "deduplicate-pane")
      return reject("unexpected pane lock candidate");
    const matches =
      (event.metadata.pane?.socket === event.paneIdentity.socket &&
        event.metadata.pane?.paneId === event.paneIdentity.paneId) ||
      ((event.launch?.socketPath ?? event.defaultSocket) === event.paneIdentity.socket &&
        event.launch?.paneId === event.paneIdentity.paneId);
    return accept(next, "deduplicate-pane", {
      sessionId: matches ? (event.metadata.sessionId ?? "") : undefined,
    });
  }
  if (event.type === "pane-deduplication") {
    if (
      state.kind !== "pane" ||
      !["checking", "approved", "deduplicating"].includes(state.status) ||
      state.awaiting !== "deduplicate-pane"
    )
      return reject("unexpected pane deduplication");
    const records = (event.records ?? []).filter(
      (record) => !(event.excludeCompleted && record.result),
    );
    const existing =
      records.find(
        (record) =>
          record.metadata?.pane?.socket === event.paneIdentity?.socket &&
          record.metadata?.pane?.paneId === event.paneIdentity?.paneId,
      ) ??
      records.find(
        (record) =>
          (record.launch?.socketPath ?? event.defaultSocket) === event.paneIdentity?.socket &&
          record.launch?.paneId === event.paneIdentity?.paneId &&
          record.launch?.panePid === event.paneIdentity?.panePid,
      );
    if (existing && !(event.lockedSessions ?? []).includes(existing.metadata?.sessionId ?? ""))
      return reject("Pane owner changed during adoption. Retry the adoption.");
    if (existing?.metadata?.pane) {
      if (!samePane(existing.metadata.pane, event.paneIdentity, event.paneDead))
        return reject(
          "Saved tmux server/pane identity changed. Refusing to target replacement work.",
          "pane-gone",
        );
    } else if (
      existing?.launch &&
      !event.paneDead &&
      existing.launch.paneStartToken !== event.paneIdentity?.paneToken
    ) {
      return reject("Saved native pane process identity changed", "pane-gone");
    }
    next.pendingPaneRecord = existing;
    return accept(next, "check-pane-cwd", { record: existing });
  }
  if (event.type === "pane-log-path") {
    if (state.kind !== "pane" || state.awaiting !== "create-pane")
      return reject("unexpected pane log path fact");
    if (!event.within) return reject("Pane and optional log must be within the delegated cwd");
    return accept(next, "check-pane-log-owner");
  }
  if (event.type === "pane-log-facts") {
    if (state.kind !== "pane" || state.awaiting !== "check-pane-log-owner")
      return reject("unexpected pane log facts");
    if (event.uid !== event.currentUid || !event.regular)
      return reject("Log must be a same-user regular file");
    return accept(next, "create-pane-metadata");
  }
  if (event.type === "pane-cwd") {
    if (state.kind !== "pane" || state.awaiting !== "check-pane-cwd")
      return reject("unexpected pane cwd fact");
    if (!event.within) return reject("Pane and optional log must be within the delegated cwd");
    if (!state.pendingPaneRecord) {
      next.status = "deduplicating";
      return accept(next, "create-pane");
    }
    return accept(next, "check-pane-owner", { record: state.pendingPaneRecord });
  }
  if (event.type === "pane-owner") {
    if (state.kind !== "pane" || state.awaiting !== "check-pane-owner" || !state.pendingPaneRecord)
      return reject("unexpected pane owner facts");
    const existing = state.pendingPaneRecord;
    const ownerIsLive =
      existing.metadata?.ownerPid !== event.currentPid &&
      event.liveOwnerToken !== undefined &&
      (!existing.metadata?.ownerToken || event.liveOwnerToken === existing.metadata.ownerToken);
    if (ownerIsLive) return reject("Pane is managed by another live Pi session");
    if (
      state.identity.childId &&
      existing.metadata?.sessionId === state.identity.sessionId &&
      existing.metadata?.childId !== state.identity.childId
    )
      return reject("Pane belongs to another task in this session");
    const alreadyOwned =
      existing.metadata?.sessionId === state.identity.sessionId &&
      existing.metadata?.ownerPid === event.currentPid;
    if (alreadyOwned) {
      next.status = "done";
      return accept(next, "return-existing", { record: existing });
    }
    next.status = "deduplicating";
    return accept(next, "update-pane", { record: existing });
  }
  if (event.type === "pane-update-record") {
    if (state.kind !== "pane" || state.awaiting !== "update-pane" || !state.pendingPaneRecord)
      return reject("unexpected pane update record");
    if (JSON.stringify(event.current) !== JSON.stringify(state.pendingPaneRecord.metadata))
      return reject("Pane owner changed during adoption. Retry the adoption.");
    return accept(
      next,
      state.pendingPaneRecord.metadata.pane ? "claim-pane" : "replace-native-owner",
    );
  }
  if (event.type === "process-cwd") {
    if (
      state.kind !== "process" ||
      state.status !== "deduplicating" ||
      state.awaiting !== "create-process"
    )
      return reject("unexpected process cwd fact");
    if (event.currentToken !== event.expectedToken)
      return reject("Process identity changed during adoption");
    if (!event.within) return reject("Adopted process and log must be within the delegated cwd");
    return accept(next, "continue-process");
  }
  return reject("unknown adoption event");
}
