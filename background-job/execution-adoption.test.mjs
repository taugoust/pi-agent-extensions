import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, isAbsolute } from "node:path";
import { test } from "node:test";
import { step } from "./execution-machine.mjs";

const empty = () => ({ status: "empty" });
const transition = (state, event) => step(state, { type: "adoption", event });
const advance = (state, event) => {
  const before = structuredClone(state);
  const outcome = transition(state, event);
  assert.deepEqual(state, before);
  assert.equal(outcome.rejected, undefined, outcome.rejected);
  return outcome;
};
const rejection = (state, event) => {
  const outcome = transition(state, event);
  assert.equal(typeof outcome.rejected, "string");
  return outcome.rejected;
};
const processRequest = {
  pid: 73,
  cwd: "/worker",
  sessionId: "owner",
  childId: "child",
  logPath: "/worker/log",
};
const paneIdentity = {
  socket: "/tmux/socket",
  sessionId: "$1",
  windowId: "@1",
  serverPid: 20,
  serverToken: "server-start",
  paneId: "%1",
  panePid: 21,
  paneToken: "linux-proc:333",
  created: "time",
  controlToken: "control",
};
const paneRequest = { paneId: "%1", cwd: "/worker", sessionId: "owner", childId: "child" };
const start = (kind, request, extra = {}) =>
  advance(empty(), { type: "request", kind, request, ...extra }).state;
const pathFact = { type: "process-paths", processWithin: true, logWithin: true };
const processFacts = {
  type: "process-facts",
  ownerUid: 1000,
  currentUid: 1000,
  supervised: true,
};
const approvedProcessSubject = { pid: "73", start_token: "123", log_path: "/worker/log" };
const baseProcessRecord = (changes = {}) => ({
  metadata: {
    ownerPid: 73,
    sessionId: "owner",
    childId: "child",
    observed: { pid: 73, startToken: "linux-proc:123", logPath: "/worker/log" },
  },
  ...changes,
});
const paneAvailability = (state, facts = {}) => {
  state = advance(state, { type: "pane-controller", ...facts }).state;
  const ownerProbe = advance(state, { type: "pane-owner-probe", currentPid: 44 });
  if (ownerProbe.effect !== "probe-pane-owner") return ownerProbe.state;
  return advance(ownerProbe.state, { type: "pane-owner-result" }).state;
};
const paneCheckReady = ({ gated = false, hasLogPath = false } = {}) => {
  let state = start("pane", paneRequest, { gated, hasLogPath });
  state = advance(state, { type: "pane-host", paneSocket: paneIdentity.socket }).state;
  return paneAvailability(state);
};
const readyPane = ({ gated, records = [], currentJob } = {}) =>
  advance(paneCheckReady(), {
    type: "pane-authorization",
    gated: !!gated,
    logPathValid: true,
    available: true,
    paneWithin: true,
    records,
    paneIdentity,
    paneDead: false,
    currentJob,
    currentPid: 44,
  }).state;
const beginProcess = ({ supervised = true } = {}) => {
  let state = start("process", processRequest, {
    linux: true,
    gated: supervised,
    hasLogPath: true,
  });
  if (supervised)
    state = advance(state, { type: "process-log-authorization", authorized: true }).state;
  state = advance(state, pathFact).state;
  return advance(state, {
    ...processFacts,
    supervised,
    ...(supervised ? {} : { logStat: { uid: 1000, regular: true } }),
  }).state;
};

test("request facts are validated and invalid transition order is rejected", () => {
  rejection(empty(), { type: "request", kind: "process", request: processRequest });
  rejection(empty(), {
    type: "request",
    kind: "process",
    request: { ...processRequest, pid: 0 },
    linux: true,
  });
  rejection(empty(), {
    type: "request",
    kind: "pane",
    request: { ...paneRequest, sessionId: "" },
  });
  const gatedProcess = start("process", processRequest, {
    linux: true,
    gated: true,
    hasLogPath: true,
  });
  rejection(gatedProcess, { type: "process-paths", processWithin: true, logWithin: true });
  assert.equal(
    rejection(gatedProcess, {
      type: "process-log-authorization",
      authorized: false,
      reason: "denied",
    }),
    "denied",
  );
  const gatedPane = start("pane", paneRequest, { gated: true, hasLogPath: true });
  rejection(gatedPane, { type: "pane-log-authorization", authorized: false });
  rejection(empty(), { type: "request", kind: "unknown", request: {} });
  let state = start("process", processRequest, { linux: true });
  rejection(state, { type: "unknown-adoption-event" });
  for (const event of [
    { type: "process-facts", ...processFacts },
    {
      type: "process-reuse",
      records: [],
      currentPid: 73,
      startToken: "linux-proc:123",
      logPath: "/worker/log",
    },
    {
      type: "process-approved",
      originalToken: "linux-proc:123",
      currentToken: "linux-proc:123",
      approvedSubject: approvedProcessSubject,
      logPath: "/worker/log",
    },
    {
      type: "process-deduplication",
      records: [],
      startToken: "linux-proc:123",
      logPath: "/worker/log",
    },
    { type: "process-cwd", within: true },
  ])
    rejection(state, event);
  rejection(state, { type: "process-paths", processWithin: false, logWithin: true });
  state = advance(state, pathFact).state;
  rejection(state, { ...processFacts, ownerUid: 2000 });
  rejection(state, {
    ...processFacts,
    supervised: false,
    logStat: { uid: 1000, regular: false },
  });
});

test("process reuse compares raw records and requires a live same-owner match", () => {
  const state = beginProcess();
  const reuseEvent = (records) => ({
    type: "process-reuse",
    records,
    currentPid: 73,
    startToken: "linux-proc:123",
    logPath: "/worker/log",
  });
  const existing = baseProcessRecord();
  const reused = advance(state, reuseEvent([existing]));
  assert.equal(reused.effect, "return-existing");
  assert.equal(reused.record, existing);
  for (const rejectedRecord of [
    baseProcessRecord({ result: { status: "completed" } }),
    baseProcessRecord({ metadata: { ...baseProcessRecord().metadata, ownerPid: 99 } }),
    baseProcessRecord({ metadata: { ...baseProcessRecord().metadata, childId: "other" } }),
    baseProcessRecord({
      metadata: {
        ...baseProcessRecord().metadata,
        observed: { ...baseProcessRecord().metadata.observed, startToken: "other" },
      },
    }),
  ]) {
    const approval = advance(state, reuseEvent([rejectedRecord]));
    assert.equal(approval.effect, "approve-process");
  }
  rejection(advance(state, reuseEvent([])).state, {
    type: "process-reuse",
    records: [],
    currentPid: 73,
    startToken: "linux-proc:123",
    logPath: "/worker/log",
  });
});

test("approval outcome compares raw process tokens and approved subject", () => {
  const state = advance(beginProcess(), {
    type: "process-reuse",
    records: [],
    currentPid: 73,
    startToken: "linux-proc:123",
    logPath: "/worker/log",
  }).state;
  const identity = {
    type: "process-approval-identity",
    originalToken: "linux-proc:123",
    firstToken: "linux-proc:123",
  };
  const approved = {
    type: "process-approved",
    currentToken: "linux-proc:123",
    approvedSubject: approvedProcessSubject,
    logPath: "/worker/log",
  };
  rejection(state, approved);
  rejection(state, { ...identity, firstToken: "linux-proc:124" });
  const subjectPhase = advance(state, identity).state;
  assert.equal(advance(subjectPhase, approved).effect, "open-process-log");
  rejection(subjectPhase, { ...approved, currentToken: "linux-proc:124" });
  rejection(subjectPhase, {
    ...approved,
    approvedSubject: { ...approvedProcessSubject, pid: "74" },
  });
  assert.equal(
    rejection(state, { ...identity, type: "process-approval-refused", reason: "denied" }),
    "denied",
  );
  rejection(start("process", processRequest, { linux: true }), {
    type: "process-approval-refused",
    reason: "denied",
  });
});

test("final process dedup preserves identity for terminal and prior-owner records", () => {
  const state = beginProcess({ supervised: false });
  const terminalPriorOwner = baseProcessRecord({
    result: { status: "completed" },
    metadata: { ...baseProcessRecord().metadata, ownerPid: 808 },
  });
  const returned = advance(state, {
    type: "process-deduplication",
    records: [terminalPriorOwner],
    startToken: "linux-proc:123",
    logPath: "/worker/log",
  });
  assert.equal(returned.effect, "return-existing");
  assert.equal(returned.record, terminalPriorOwner);
  const created = advance(state, {
    type: "process-deduplication",
    records: [
      baseProcessRecord({ metadata: { ...baseProcessRecord().metadata, sessionId: "other" } }),
    ],
    startToken: "linux-proc:123",
    logPath: "/worker/log",
  });
  assert.equal(created.effect, "create-process");
  rejection(state, { type: "process-cwd", within: true });
  rejection(created.state, { type: "process-cwd", within: false });
  assert.equal(
    advance(created.state, { type: "process-cwd", within: true }).effect,
    "continue-process",
  );
});

test("pane authorization compares session, owner, child, pane and job identities", () => {
  let state = start("pane", paneRequest);
  rejection(state, {
    type: "pane-authorization",
    gated: true,
    logPathValid: true,
    available: true,
    paneWithin: true,
    records: [],
    paneIdentity,
    currentPid: 3,
  });
  rejection(state, {
    type: "pane-host",
    currentPaneId: "%1",
    currentSocket: "/tmux/socket",
    paneSocket: "/tmux/socket",
  });
  state = advance(state, {
    type: "pane-host",
    currentPaneId: "%1",
    currentSocket: "/different",
    paneSocket: "/tmux/socket",
  }).state;
  rejection(state, { type: "pane-controller", piPid: 7, piPidToken: "live" });
  const controller = advance(state, { type: "pane-controller" });
  assert.equal(controller.effect, "check-pane-owner");
  rejection(controller.state, { type: "pane-owner-probe", owner: "malformed", currentPid: 44 });
  rejection(controller.state, {
    type: "pane-owner-probe",
    owner: undefined,
    controlToken: "control",
    currentPid: 44,
  });
  assert.equal(
    advance(controller.state, {
      type: "pane-owner-probe",
      owner: `44:${"a".repeat(64)}`,
      currentPid: 44,
    }).effect,
    "check-pane-availability",
  );
  const ownerToken = "linux-proc:owner";
  const ownerHash = createHash("sha256").update(ownerToken).digest("hex");
  const probe = advance(controller.state, {
    type: "pane-owner-probe",
    owner: `99:${ownerHash}`,
    currentPid: 44,
  });
  assert.equal(probe.effect, "probe-pane-owner");
  rejection(probe.state, { type: "pane-owner-result", ownerProcessToken: ownerToken });
  assert.equal(
    advance(probe.state, { type: "pane-owner-result", ownerProcessToken: "different" }).effect,
    "check-pane-availability",
  );
  state = paneAvailability(state);
  const existing = {
    metadata: {
      sessionId: "owner",
      childId: "child",
      ownerPid: 44,
      ownerToken: "owner-token",
      pane: { ...paneIdentity, job: { pid: 55, token: "job-token" } },
    },
  };
  const auth = (records) => ({
    type: "pane-authorization",
    gated: true,
    logPathValid: true,
    available: true,
    paneWithin: true,
    records,
    paneIdentity,
    paneDead: false,
    currentPid: 44,
  });
  const authorize = (records, currentJob = { pid: 55, token: "job-token" }) => {
    const ready = paneCheckReady({ gated: true });
    const outcome = advance(ready, auth(records));
    return outcome.effect === "probe-pane-owned-job"
      ? advance(outcome.state, { type: "pane-job-owner", currentJob })
      : outcome;
  };
  assert.equal(authorize([existing]).effect, "deduplicate-pane");
  const legacySessionIdentity = {
    ...paneIdentity,
    windowId: undefined,
    sessionId: "another-session",
  };
  assert.equal(
    authorize([{ metadata: { ...existing.metadata, pane: legacySessionIdentity } }]).effect,
    "check-pane-approval-cwd",
  );
  assert.equal(
    authorize([existing], { pid: 55, token: "replaced" }).effect,
    "check-pane-approval-cwd",
  );
  assert.equal(
    authorize([{ metadata: { ...existing.metadata, sessionId: "other" } }]).effect,
    "check-pane-approval-cwd",
  );
  const approvalPending = authorize([]).state;
  const approvalRequest = advance(approvalPending, {
    type: "pane-approval-cwd",
    within: true,
  }).state;
  rejection(approvalRequest, { type: "pane-approval-job" });
  const jobApproval = advance(approvalRequest, {
    type: "pane-approval-job",
    job: { pid: 55, token: "linux-proc:222" },
  }).state;
  assert.equal(
    rejection(jobApproval, { type: "pane-approval-refused", reason: "denied" }),
    "denied",
  );
  const ready = paneCheckReady({ gated: true, hasLogPath: true });
  rejection(ready, {
    type: "pane-authorization",
    gated: true,
    records: [],
    paneIdentity,
    paneDead: false,
    currentPid: 44,
  });
  assert.equal(
    rejection(ready, { type: "pane-log-authorization", authorized: false, reason: "not allowed" }),
    "not allowed",
  );
  const authorized = advance(ready, { type: "pane-log-authorization", authorized: true });
  assert.equal(authorized.effect, "check-pane-availability");
  rejection(authorized.state, { type: "pane-log-authorization", authorized: true });
});

test("pane approval compares actual pane, foreground-job and approved-subject identities", () => {
  let state = paneCheckReady({ gated: true });
  state = advance(state, {
    type: "pane-authorization",
    gated: true,
    records: [],
    paneIdentity,
    paneDead: false,
    currentPid: 44,
  }).state;
  rejection(state, { type: "pane-approval-job", job: { pid: 55, token: "linux-proc:222" } });
  state = advance(state, { type: "pane-approval-cwd", within: true }).state;
  const approvedJob = { pid: 55, token: "linux-proc:222" };
  rejection(state, { type: "pane-approval-job" });
  state = advance(state, { type: "pane-approval-job", job: approvedJob }).state;
  const approvedSubject = {
    tmux_socket: paneIdentity.socket,
    pane_id: paneIdentity.paneId,
    pane_start: "333",
    pid: "55",
    start_token: "222",
  };
  const recheck = {
    type: "pane-recheck",
    approvedPane: paneIdentity,
    currentPane: paneIdentity,
    paneDead: false,
  };
  rejection(state, { ...recheck, currentPane: { ...paneIdentity, paneToken: "replacement" } });
  state = advance(state, recheck).state;
  const firstJobCheck = { type: "pane-job-rechecked", approvedJob, firstJob: approvedJob };
  rejection(state, { ...firstJobCheck, firstJob: { pid: 56, token: approvedJob.token } });
  state = advance(state, firstJobCheck).state;
  const event = {
    type: "pane-approved",
    currentPane: paneIdentity,
    currentJob: approvedJob,
    approvedSubject,
  };
  const approved = advance(state, event);
  assert.equal(approved.effect, "check-pane-controller");
  rejection(state, { ...event, approvedSubject: { ...approvedSubject, pane_id: "%2" } });
  const afterApproval = paneAvailability(approved.state);
  assert.equal(afterApproval.awaiting, "deduplicate-pane");
  rejection(state, { ...event, type: "pane-approval-refused", reason: "denied" });
});

test("pane dedup compares exact record identity and applies lock, owner, and child guards", () => {
  let state = paneCheckReady();
  state = advance(state, {
    type: "pane-authorization",
    gated: false,
    records: [],
    paneIdentity,
    paneDead: false,
    currentPid: 44,
  }).state;
  const record = {
    metadata: {
      sessionId: "previous",
      childId: "other",
      ownerPid: 99,
      ownerToken: "previous-token",
      pane: paneIdentity,
    },
  };
  const dedup = {
    type: "pane-deduplication",
    records: [record],
    paneIdentity,
    paneDead: false,
    defaultSocket: "/tmux/socket",
    excludeCompleted: false,
    lockedSessions: ["previous"],
  };
  assert.equal(advance(state, dedup).effect, "check-pane-cwd");
  rejection(state, { ...dedup, lockedSessions: [] });
  const completedMatchingRecord = { ...record, result: { status: "completed" } };
  assert.equal(
    advance(state, {
      ...dedup,
      records: [completedMatchingRecord],
      excludeCompleted: true,
      lockedSessions: [],
    }).effect,
    "check-pane-cwd",
  );
  const nativeDefaultSocket = {
    metadata: { sessionId: "previous" },
    launch: {
      paneId: paneIdentity.paneId,
      panePid: paneIdentity.panePid,
      paneStartToken: paneIdentity.paneToken,
    },
  };
  assert.equal(
    advance(state, { ...dedup, records: [nativeDefaultSocket], lockedSessions: ["previous"] })
      .effect,
    "check-pane-cwd",
  );
  const replacedNativePane = transition(state, {
    ...dedup,
    records: [
      {
        launch: {
          socketPath: "/tmux/socket",
          paneId: "%1",
          panePid: 21,
          paneStartToken: "different",
        },
        metadata: { sessionId: "previous" },
      },
    ],
  });
  assert.equal(replacedNativePane.errorKind, "pane-gone");
  const replacedAdoptedPane = transition(state, {
    ...dedup,
    records: [record],
    paneIdentity: { ...paneIdentity, panePid: 900 },
  });
  assert.equal(replacedAdoptedPane.errorKind, "pane-gone");
  const path = advance(state, dedup).state;
  rejection(path, { type: "pane-owner", lockedSessions: [], currentPid: 44 });
  const checkOwner = advance(path, { type: "pane-cwd", within: true }).state;
  assert.equal(
    advance(checkOwner, { type: "pane-owner", lockedSessions: [], currentPid: 44 }).effect,
    "update-pane",
  );
  rejection(checkOwner, {
    type: "pane-owner",
    lockedSessions: ["previous"],
    currentPid: 44,
    liveOwnerToken: "previous-token",
  });
  const taskRecord = { metadata: { ...record.metadata, sessionId: "owner", childId: "different" } };
  let taskState = advance(state, {
    ...dedup,
    records: [taskRecord],
    lockedSessions: ["owner"],
  }).state;
  taskState = advance(taskState, { type: "pane-cwd", within: true }).state;
  rejection(taskState, {
    type: "pane-owner",
    lockedSessions: ["owner"],
    currentPid: 44,
    liveOwnerToken: undefined,
  });
  const update = advance(checkOwner, {
    type: "pane-owner",
    lockedSessions: ["previous"],
    currentPid: 44,
    liveOwnerToken: "stale-token",
  });
  assert.equal(update.effect, "update-pane");
  assert.equal(update.record, record);
  const ownRecord = {
    metadata: { ...record.metadata, sessionId: "owner", childId: "child", ownerPid: 44 },
  };
  let ownState = advance(state, {
    ...dedup,
    records: [ownRecord],
    lockedSessions: ["owner"],
  }).state;
  ownState = advance(ownState, { type: "pane-cwd", within: true }).state;
  const alreadyOwned = advance(ownState, {
    type: "pane-owner",
    lockedSessions: ["owner"],
    currentPid: 44,
  });
  assert.equal(alreadyOwned.effect, "return-existing");
  assert.equal(alreadyOwned.record, ownRecord);
  const noRecord = advance(state, { ...dedup, records: [] }).state;
  const createPane = advance(noRecord, { type: "pane-cwd", within: true }).state;
  assert.equal(createPane.awaiting, "create-pane");
  rejection(createPane, { type: "pane-log-path", within: false });
  const logOwnerCheck = advance(createPane, { type: "pane-log-path", within: true }).state;
  rejection(logOwnerCheck, {
    type: "pane-log-facts",
    uid: 1001,
    currentUid: 1000,
    regular: true,
  });
  rejection(logOwnerCheck, {
    type: "pane-log-facts",
    uid: 1000,
    currentUid: 1000,
    regular: false,
  });
  assert.equal(
    advance(logOwnerCheck, { type: "pane-log-facts", uid: 1000, currentUid: 1000, regular: true })
      .effect,
    "create-pane-metadata",
  );
  rejection(noRecord, { type: "pane-owner", lockedSessions: [], currentPid: 44 });
});

test("all phase, identity and confinement rejections are covered", () => {
  const processInitial = start("process", processRequest, { linux: true });
  for (const event of [
    { type: "request", kind: "pane", request: paneRequest },
    { type: "process-log-authorization", authorized: true },
    { type: "process-approval-identity", originalToken: "a", firstToken: "a" },
    {
      type: "process-approved",
      currentToken: "linux-proc:123",
      approvedSubject: approvedProcessSubject,
      logPath: "/worker/log",
    },
    { type: "pane-host", paneSocket: paneIdentity.socket },
    { type: "pane-controller" },
    { type: "pane-owner-probe", currentPid: 44 },
    { type: "pane-owner-result" },
    { type: "pane-job-owner" },
    { type: "pane-approval-cwd", within: true },
    {
      type: "pane-recheck",
      approvedPane: paneIdentity,
      currentPane: paneIdentity,
      paneDead: false,
    },
    { type: "pane-job-rechecked" },
    { type: "pane-approved" },
    { type: "pane-deduplication" },
    { type: "pane-log-path", within: true },
    { type: "pane-log-facts", uid: 1, currentUid: 1, regular: true },
    { type: "pane-cwd", within: true },
    { type: "pane-owner", lockedSessions: [], currentPid: 44 },
    {
      type: "pane-lock-candidate",
      metadata: {},
      paneIdentity,
      defaultSocket: paneIdentity.socket,
    },
    { type: "process-cwd", within: true, expectedToken: "a", currentToken: "a" },
  ])
    rejection(processInitial, event);

  const terminalRecord = advance(beginProcess(), {
    type: "process-reuse",
    records: [baseProcessRecord()],
    currentPid: 73,
    startToken: "linux-proc:123",
    logPath: "/worker/log",
  });
  assert.equal(terminalRecord.effect, "return-existing");
  rejection(terminalRecord.state, {
    type: "process-paths",
    processWithin: true,
    logWithin: true,
  });

  const panes = paneCheckReady({ gated: true });
  for (const [approvedPane, currentPane] of [
    [undefined, paneIdentity],
    [paneIdentity, undefined],
    [paneIdentity, { ...paneIdentity, serverPid: 999 }],
    [paneIdentity, { ...paneIdentity, serverToken: "replacement-server" }],
    [paneIdentity, { ...paneIdentity, windowId: "@2" }],
    [paneIdentity, { ...paneIdentity, paneToken: "linux-proc:replacement" }],
    [paneIdentity, { ...paneIdentity, controlToken: "replacement-control" }],
  ]) {
    const pending = advance(panes, {
      type: "pane-authorization",
      gated: true,
      records: [],
      paneIdentity,
      paneDead: false,
      currentPid: 44,
    }).state;
    const cwd = advance(pending, { type: "pane-approval-cwd", within: true }).state;
    const job = advance(cwd, {
      type: "pane-approval-job",
      job: { pid: 55, token: "linux-proc:222" },
    }).state;
    rejection(job, { type: "pane-recheck", approvedPane, currentPane, paneDead: false });
  }
  const approvalPending = advance(panes, {
    type: "pane-authorization",
    gated: true,
    records: [],
    paneIdentity,
    paneDead: false,
    currentPid: 44,
  }).state;
  rejection(approvalPending, {
    type: "pane-deduplication",
    records: [],
    paneIdentity,
    paneDead: false,
    defaultSocket: paneIdentity.socket,
    excludeCompleted: false,
    lockedSessions: [],
  });
  rejection(approvalPending, { type: "pane-approval-cwd", within: false });
  const needsApproval = advance(approvalPending, { type: "pane-approval-cwd", within: true }).state;
  assert.equal(
    rejection(needsApproval, { type: "pane-approval-refused", reason: "denied" }),
    "denied",
  );
  const approvalJob = { pid: 55, token: "linux-proc:222" };
  rejection(needsApproval, { type: "pane-approval-job" });
  const approvalAuthorized = advance(needsApproval, {
    type: "pane-approval-job",
    job: approvalJob,
  }).state;
  assert.equal(
    rejection(approvalAuthorized, { type: "pane-approval-refused", reason: "denied" }),
    "denied",
  );
  rejection(approvalAuthorized, {
    type: "pane-recheck",
    approvedPane: { ...paneIdentity, paneToken: undefined },
    currentPane: { ...paneIdentity, paneToken: undefined },
    paneDead: false,
  });
  const rechecked = advance(approvalAuthorized, {
    type: "pane-recheck",
    approvedPane: paneIdentity,
    currentPane: paneIdentity,
    paneDead: false,
  }).state;
  rejection(rechecked, {
    type: "pane-job-rechecked",
    approvedJob: approvalJob,
    firstJob: { pid: 2, token: "a" },
  });
  const jobChecked = advance(rechecked, {
    type: "pane-job-rechecked",
    approvedJob: approvalJob,
    firstJob: approvalJob,
  }).state;
  rejection(jobChecked, {
    type: "pane-approved",
    currentPane: paneIdentity,
    currentJob: { pid: 55, token: "linux-proc:222" },
    approvedSubject: {},
  });
  const approvedSubject = {
    tmux_socket: paneIdentity.socket,
    pane_id: paneIdentity.paneId,
    pane_start: "333",
    pid: "55",
    start_token: "222",
  };
  const approved = advance(jobChecked, {
    type: "pane-approved",
    currentPane: paneIdentity,
    currentJob: { pid: 55, token: "linux-proc:222" },
    approvedSubject,
  }).state;
  const dedupState = paneAvailability(approved);
  rejection(dedupState, {
    type: "pane-approved",
    currentPane: paneIdentity,
    currentJob: { pid: 55, token: "linux-proc:222" },
    approvedSubject,
  });
  assert.equal(
    advance(dedupState, {
      type: "pane-deduplication",
      records: [],
      paneIdentity,
      paneDead: false,
      defaultSocket: paneIdentity.socket,
      excludeCompleted: false,
      lockedSessions: [],
    }).effect,
    "check-pane-cwd",
  );

  const createPane = advance(readyPane({ gated: false }), {
    type: "pane-deduplication",
    records: [],
    paneIdentity,
    paneDead: false,
    defaultSocket: paneIdentity.socket,
    excludeCompleted: false,
  }).state;
  rejection(createPane, { type: "pane-log-path", within: true });
  rejection(createPane, { type: "pane-log-facts", uid: 1, currentUid: 1, regular: true });
  rejection(readyPane({ gated: false }), { type: "pane-cwd", within: true });
  rejection(createPane, { type: "pane-cwd", within: false });
  const cwdPending = advance(createPane, { type: "pane-cwd", within: true }).state;
  rejection(cwdPending, { type: "pane-cwd", within: false });
  rejection(cwdPending, { type: "pane-log-facts", uid: 1, currentUid: 1, regular: true });
  rejection(cwdPending, { type: "pane-owner", lockedSessions: [], currentPid: 44 });

  const paneRecord = {
    metadata: { sessionId: "owner", childId: "child", ownerPid: 44, pane: paneIdentity },
  };
  const existingPane = advance(readyPane({ gated: false }), {
    type: "pane-deduplication",
    records: [paneRecord],
    paneIdentity,
    paneDead: false,
    defaultSocket: paneIdentity.socket,
    excludeCompleted: false,
    lockedSessions: ["owner"],
  }).state;
  rejection(existingPane, { type: "pane-owner", lockedSessions: [], currentPid: 44 });
  const afterCwd = advance(existingPane, { type: "pane-cwd", within: true }).state;
  assert.equal(
    advance(afterCwd, { type: "pane-owner", lockedSessions: ["owner"], currentPid: 44 }).effect,
    "return-existing",
  );
  const processCreate = advance(beginProcess({ supervised: false }), {
    type: "process-deduplication",
    records: [],
    startToken: "linux-proc:123",
    logPath: "/worker/log",
  }).state;
  rejection(processCreate, {
    type: "process-cwd",
    expectedToken: "old",
    currentToken: "new",
    within: true,
  });
});

test("pane lock candidate and update-record events preserve identities and phases", () => {
  const state = readyPane({ gated: false });
  const metadata = { sessionId: "previous", pane: paneIdentity };
  const candidate = advance(state, {
    type: "pane-lock-candidate",
    metadata,
    launch: undefined,
    paneIdentity,
    defaultSocket: "/tmux/socket",
  });
  assert.equal(candidate.effect, "deduplicate-pane");
  assert.equal(candidate.sessionId, "previous");
  assert.equal(candidate.state.awaiting, "deduplicate-pane");
  assert.equal(
    advance(state, {
      type: "pane-lock-candidate",
      metadata: { sessionId: "native" },
      launch: { socketPath: "/tmux/socket", paneId: "%1" },
      paneIdentity,
      defaultSocket: "/tmux/socket",
    }).sessionId,
    "native",
  );
  assert.equal(
    advance(state, {
      type: "pane-lock-candidate",
      metadata: { sessionId: "other", pane: { socket: "/elsewhere", paneId: "%9" } },
      paneIdentity,
      defaultSocket: "/tmux/socket",
    }).sessionId,
    undefined,
  );
  rejection(empty(), {
    type: "pane-lock-candidate",
    metadata,
    paneIdentity,
    defaultSocket: "/tmux/socket",
  });

  const existing = {
    metadata: {
      sessionId: "previous",
      childId: "old",
      ownerPid: 99,
      ownerToken: "old-token",
      pane: paneIdentity,
    },
  };
  let pending = advance(state, {
    type: "pane-deduplication",
    records: [existing],
    paneIdentity,
    paneDead: false,
    defaultSocket: "/tmux/socket",
    excludeCompleted: false,
    lockedSessions: ["previous"],
  }).state;
  pending = advance(pending, { type: "pane-cwd", within: true }).state;
  pending = advance(pending, {
    type: "pane-owner",
    lockedSessions: ["previous"],
    currentPid: 44,
  }).state;
  assert.equal(pending.awaiting, "update-pane");
  assert.equal(
    advance(pending, { type: "pane-update-record", current: existing.metadata }).effect,
    "claim-pane",
  );
  rejection(pending, {
    type: "pane-update-record",
    current: { ...existing.metadata, childId: "changed" },
  });
  rejection(state, { type: "pane-update-record", current: metadata });
  rejection(pending, {
    type: "pane-lock-candidate",
    metadata,
    paneIdentity,
    defaultSocket: "/tmux/socket",
  });

  const native = {
    metadata: { sessionId: "previous", childId: "old", ownerPid: 99 },
    launch: {
      socketPath: "/tmux/socket",
      paneId: "%1",
      panePid: 21,
      paneStartToken: paneIdentity.paneToken,
    },
  };
  let nativePending = advance(state, {
    type: "pane-deduplication",
    records: [native],
    paneIdentity,
    paneDead: false,
    defaultSocket: "/tmux/socket",
    excludeCompleted: false,
    lockedSessions: ["previous"],
  }).state;
  nativePending = advance(nativePending, { type: "pane-cwd", within: true }).state;
  nativePending = advance(nativePending, {
    type: "pane-owner",
    lockedSessions: ["previous"],
    currentPid: 44,
  }).state;
  assert.equal(
    advance(nativePending, { type: "pane-update-record", current: native.metadata }).effect,
    "replace-native-owner",
  );
});

test("separate actual linked worktrees supply distinct harness and worker cwd facts", async () => {
  const root = await mkdtemp(join(tmpdir(), "adoption-worktrees-"));
  const repo = join(root, "repo");
  const harness = join(root, "harness-worktree");
  const worker = join(root, "worker-worktree");
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { stdio: "ignore" });
  try {
    execFileSync("git", ["init", repo], { stdio: "ignore" });
    git("config", "user.name", "Adoption test");
    git("config", "user.email", "adoption@example.test");
    await import("node:fs/promises").then(({ writeFile }) =>
      writeFile(join(repo, "tracked"), "base\n"),
    );
    git("add", "tracked");
    git(
      "-c",
      "user.name=Adoption test",
      "-c",
      "user.email=adoption@example.test",
      "commit",
      "-m",
      "base",
    );
    git("worktree", "add", "-b", "harness", harness, "HEAD");
    git("worktree", "add", "-b", "worker", worker, "HEAD");
    const harnessCwd = await realpath(harness);
    const workerCwd = await realpath(worker);
    assert.notEqual(harnessCwd, workerCwd);
    assert.equal(
      execFileSync("git", ["-C", harnessCwd, "rev-parse", "--git-common-dir"], {
        encoding: "utf8",
      }).trim(),
      execFileSync("git", ["-C", workerCwd, "rev-parse", "--git-common-dir"], {
        encoding: "utf8",
      }).trim(),
    );
    const workerProcessCwd = await realpath(workerCwd);
    const rel = relative(workerCwd, workerProcessCwd);
    const processWithin = rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
    const state = start(
      "process",
      { ...processRequest, cwd: workerCwd, harnessCwd },
      { linux: true },
    );
    const next = advance(state, { type: "process-paths", processWithin, logWithin: true });
    assert.equal(next.effect, "check-process-owner");
    assert.equal(next.state.identity.harnessCwd, harnessCwd);
    assert.equal(next.state.identity.cwd, workerCwd);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
