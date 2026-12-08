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
  assert.match(
    rejection(empty(), { type: "request", kind: "process", request: processRequest }),
    /Linux/,
  );
  assert.match(
    rejection(empty(), {
      type: "request",
      kind: "process",
      request: { ...processRequest, pid: 0 },
      linux: true,
    }),
    /Linux/,
  );
  assert.match(
    rejection(empty(), {
      type: "request",
      kind: "pane",
      request: { ...paneRequest, sessionId: "" },
    }),
    /owner\/name/,
  );
  const gatedProcess = start("process", processRequest, {
    linux: true,
    gated: true,
    hasLogPath: true,
  });
  assert.match(
    rejection(gatedProcess, { type: "process-paths", processWithin: true, logWithin: true }),
    /unexpected/,
  );
  assert.equal(
    rejection(gatedProcess, {
      type: "process-log-authorization",
      authorized: false,
      reason: "denied",
    }),
    "denied",
  );
  const gatedPane = start("pane", paneRequest, { gated: true, hasLogPath: true });
  assert.match(
    rejection(gatedPane, { type: "pane-log-authorization", authorized: false }),
    /unexpected/,
  );
  assert.match(rejection(empty(), { type: "request", kind: "unknown", request: {} }), /unknown/);
  let state = start("process", processRequest, { linux: true });
  assert.match(rejection(state, { type: "unknown-adoption-event" }), /unknown adoption event/);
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
    assert.match(rejection(state, event), /unexpected/);
  assert.match(
    rejection(state, { type: "process-paths", processWithin: false, logWithin: true }),
    /delegated cwd/,
  );
  state = advance(state, pathFact).state;
  assert.match(rejection(state, { ...processFacts, ownerUid: 2000 }), /same-user/);
  assert.match(
    rejection(state, {
      ...processFacts,
      supervised: false,
      logStat: { uid: 1000, regular: false },
    }),
    /same-user/,
  );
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
  assert.match(
    rejection(advance(state, reuseEvent([])).state, {
      type: "process-reuse",
      records: [],
      currentPid: 73,
      startToken: "linux-proc:123",
      logPath: "/worker/log",
    }),
    /unexpected/,
  );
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
  assert.equal(rejection(state, approved), "unexpected process approval");
  assert.match(rejection(state, { ...identity, firstToken: "linux-proc:124" }), /identity changed/);
  const subjectPhase = advance(state, identity).state;
  assert.equal(advance(subjectPhase, approved).effect, "open-process-log");
  assert.match(
    rejection(subjectPhase, { ...approved, currentToken: "linux-proc:124" }),
    /changed after approval/,
  );
  assert.match(
    rejection(subjectPhase, {
      ...approved,
      approvedSubject: { ...approvedProcessSubject, pid: "74" },
    }),
    /changed after approval/,
  );
  assert.equal(
    rejection(state, { ...identity, type: "process-approval-refused", reason: "denied" }),
    "denied",
  );
  assert.match(
    rejection(start("process", processRequest, { linux: true }), {
      type: "process-approval-refused",
      reason: "denied",
    }),
    /unexpected/,
  );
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
  assert.match(rejection(state, { type: "process-cwd", within: true }), /unexpected/);
  assert.match(rejection(created.state, { type: "process-cwd", within: false }), /delegated cwd/);
  assert.equal(
    advance(created.state, { type: "process-cwd", within: true }).effect,
    "continue-process",
  );
});

test("pane authorization compares session, owner, child, pane and job identities", () => {
  let state = start("pane", paneRequest);
  assert.match(
    rejection(state, {
      type: "pane-authorization",
      gated: true,
      logPathValid: true,
      available: true,
      paneWithin: true,
      records: [],
      paneIdentity,
      currentPid: 3,
    }),
    /unexpected/,
  );
  assert.match(
    rejection(state, {
      type: "pane-host",
      currentPaneId: "%1",
      currentSocket: "/tmux/socket",
      paneSocket: "/tmux/socket",
    }),
    /hosting/,
  );
  state = advance(state, {
    type: "pane-host",
    currentPaneId: "%1",
    currentSocket: "/different",
    paneSocket: "/tmux/socket",
  }).state;
  assert.match(
    rejection(state, { type: "pane-controller", piPid: 7, piPidToken: "live" }),
    /live Pi controller/,
  );
  const controller = advance(state, { type: "pane-controller" });
  assert.equal(controller.effect, "check-pane-owner");
  assert.match(
    rejection(controller.state, { type: "pane-owner-probe", owner: "malformed", currentPid: 44 }),
    /unrecognized/,
  );
  assert.match(
    rejection(controller.state, {
      type: "pane-owner-probe",
      owner: undefined,
      controlToken: "control",
      currentPid: 44,
    }),
    /incomplete/,
  );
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
  assert.match(
    rejection(probe.state, { type: "pane-owner-result", ownerProcessToken: ownerToken }),
    /managed by another live/,
  );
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
  assert.match(rejection(approvalRequest, { type: "pane-approval-job" }), /no foreground job/);
  const jobApproval = advance(approvalRequest, {
    type: "pane-approval-job",
    job: { pid: 55, token: "linux-proc:222" },
  }).state;
  assert.equal(
    rejection(jobApproval, { type: "pane-approval-refused", reason: "denied" }),
    "denied",
  );
  const ready = paneCheckReady({ gated: true, hasLogPath: true });
  assert.match(
    rejection(ready, {
      type: "pane-authorization",
      gated: true,
      records: [],
      paneIdentity,
      paneDead: false,
      currentPid: 44,
    }),
    /unexpected/,
  );
  assert.match(
    rejection(ready, { type: "pane-log-authorization", authorized: false, reason: "not allowed" }),
    /not allowed/,
  );
  const authorized = advance(ready, { type: "pane-log-authorization", authorized: true });
  assert.equal(authorized.effect, "check-pane-availability");
  assert.match(
    rejection(authorized.state, { type: "pane-log-authorization", authorized: true }),
    /unexpected/,
  );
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
  assert.match(
    rejection(state, { type: "pane-approval-job", job: { pid: 55, token: "linux-proc:222" } }),
    /unexpected/,
  );
  state = advance(state, { type: "pane-approval-cwd", within: true }).state;
  const approvedJob = { pid: 55, token: "linux-proc:222" };
  assert.match(rejection(state, { type: "pane-approval-job" }), /no foreground job/);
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
  assert.match(
    rejection(state, { ...recheck, currentPane: { ...paneIdentity, paneToken: "replacement" } }),
    /identity changed/,
  );
  state = advance(state, recheck).state;
  const firstJobCheck = { type: "pane-job-rechecked", approvedJob, firstJob: approvedJob };
  assert.match(
    rejection(state, { ...firstJobCheck, firstJob: { pid: 56, token: approvedJob.token } }),
    /Foreground job/,
  );
  state = advance(state, firstJobCheck).state;
  const event = {
    type: "pane-approved",
    currentPane: paneIdentity,
    currentJob: approvedJob,
    approvedSubject,
  };
  const approved = advance(state, event);
  assert.equal(approved.effect, "check-pane-controller");
  assert.match(
    rejection(state, { ...event, approvedSubject: { ...approvedSubject, pane_id: "%2" } }),
    /changed after approval/,
  );
  const afterApproval = paneAvailability(approved.state);
  assert.equal(afterApproval.awaiting, "deduplicate-pane");
  assert.match(
    rejection(state, { ...event, type: "pane-approval-refused", reason: "denied" }),
    /unexpected/,
  );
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
  assert.match(rejection(state, { ...dedup, lockedSessions: [] }), /owner changed/);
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
  assert.match(replacedNativePane.rejected, /Saved native pane/);
  assert.equal(replacedNativePane.errorKind, "pane-gone");
  const replacedAdoptedPane = transition(state, {
    ...dedup,
    records: [record],
    paneIdentity: { ...paneIdentity, panePid: 900 },
  });
  assert.match(replacedAdoptedPane.rejected, /replacement work/);
  assert.equal(replacedAdoptedPane.errorKind, "pane-gone");
  const path = advance(state, dedup).state;
  assert.match(
    rejection(path, { type: "pane-owner", lockedSessions: [], currentPid: 44 }),
    /unexpected/,
  );
  const checkOwner = advance(path, { type: "pane-cwd", within: true }).state;
  assert.equal(
    advance(checkOwner, { type: "pane-owner", lockedSessions: [], currentPid: 44 }).effect,
    "update-pane",
  );
  assert.match(
    rejection(checkOwner, {
      type: "pane-owner",
      lockedSessions: ["previous"],
      currentPid: 44,
      liveOwnerToken: "previous-token",
    }),
    /another live Pi/,
  );
  const taskRecord = { metadata: { ...record.metadata, sessionId: "owner", childId: "different" } };
  let taskState = advance(state, {
    ...dedup,
    records: [taskRecord],
    lockedSessions: ["owner"],
  }).state;
  taskState = advance(taskState, { type: "pane-cwd", within: true }).state;
  assert.match(
    rejection(taskState, {
      type: "pane-owner",
      lockedSessions: ["owner"],
      currentPid: 44,
      liveOwnerToken: undefined,
    }),
    /another task/,
  );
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
  assert.match(rejection(createPane, { type: "pane-log-path", within: false }), /delegated cwd/);
  const logOwnerCheck = advance(createPane, { type: "pane-log-path", within: true }).state;
  assert.match(
    rejection(logOwnerCheck, {
      type: "pane-log-facts",
      uid: 1001,
      currentUid: 1000,
      regular: true,
    }),
    /same-user/,
  );
  assert.match(
    rejection(logOwnerCheck, {
      type: "pane-log-facts",
      uid: 1000,
      currentUid: 1000,
      regular: false,
    }),
    /same-user/,
  );
  assert.equal(
    advance(logOwnerCheck, { type: "pane-log-facts", uid: 1000, currentUid: 1000, regular: true })
      .effect,
    "create-pane-metadata",
  );
  assert.match(
    rejection(noRecord, { type: "pane-owner", lockedSessions: [], currentPid: 44 }),
    /unexpected/,
  );
});

test("all phase, identity and confinement rejections are covered", () => {
  const processInitial = start("process", processRequest, { linux: true });
  assert.match(
    rejection(processInitial, { type: "request", kind: "pane", request: paneRequest }),
    /already started/,
  );
  assert.match(
    rejection(processInitial, { type: "process-log-authorization", authorized: true }),
    /unexpected/,
  );
  assert.match(
    rejection(processInitial, {
      type: "process-approval-identity",
      originalToken: "a",
      firstToken: "a",
    }),
    /unexpected/,
  );
  assert.match(
    rejection(processInitial, {
      type: "process-approved",
      currentToken: "linux-proc:123",
      approvedSubject: approvedProcessSubject,
      logPath: "/worker/log",
    }),
    /unexpected/,
  );
  assert.match(
    rejection(processInitial, { type: "pane-host", paneSocket: paneIdentity.socket }),
    /unexpected/,
  );
  assert.match(rejection(processInitial, { type: "pane-controller" }), /unexpected/);
  assert.match(
    rejection(processInitial, { type: "pane-owner-probe", currentPid: 44 }),
    /unexpected/,
  );
  assert.match(rejection(processInitial, { type: "pane-owner-result" }), /unexpected/);
  assert.match(
    rejection(processInitial, { type: "pane-job-owner" }),
    /unknown adoption event|unexpected/,
  );
  assert.match(
    rejection(processInitial, { type: "pane-approval-cwd", within: true }),
    /unknown adoption event|unexpected/,
  );
  assert.match(
    rejection(processInitial, {
      type: "pane-recheck",
      approvedPane: paneIdentity,
      currentPane: paneIdentity,
      paneDead: false,
    }),
    /unknown adoption event|unexpected/,
  );
  assert.match(
    rejection(processInitial, { type: "pane-job-rechecked" }),
    /unknown adoption event|unexpected/,
  );
  assert.match(
    rejection(processInitial, { type: "pane-approved" }),
    /unknown adoption event|unexpected/,
  );
  assert.match(
    rejection(processInitial, { type: "pane-deduplication" }),
    /unknown adoption event|unexpected/,
  );
  assert.match(
    rejection(processInitial, { type: "pane-log-path", within: true }),
    /unknown adoption event|unexpected/,
  );
  assert.match(
    rejection(processInitial, { type: "pane-log-facts", uid: 1, currentUid: 1, regular: true }),
    /unknown adoption event|unexpected/,
  );
  assert.match(
    rejection(processInitial, { type: "pane-cwd", within: true }),
    /unknown adoption event|unexpected/,
  );
  assert.match(
    rejection(processInitial, { type: "pane-owner", lockedSessions: [], currentPid: 44 }),
    /unknown adoption event|unexpected/,
  );
  assert.match(
    rejection(processInitial, {
      type: "pane-lock-candidate",
      metadata: {},
      paneIdentity,
      defaultSocket: paneIdentity.socket,
    }),
    /unknown adoption event|unexpected/,
  );
  assert.match(
    rejection(processInitial, {
      type: "process-cwd",
      within: true,
      expectedToken: "a",
      currentToken: "a",
    }),
    /unexpected/,
  );

  const terminalRecord = advance(beginProcess(), {
    type: "process-reuse",
    records: [baseProcessRecord()],
    currentPid: 73,
    startToken: "linux-proc:123",
    logPath: "/worker/log",
  });
  assert.equal(terminalRecord.effect, "return-existing");
  assert.match(
    rejection(terminalRecord.state, {
      type: "process-paths",
      processWithin: true,
      logWithin: true,
    }),
    /not active/,
  );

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
    assert.match(
      rejection(job, { type: "pane-recheck", approvedPane, currentPane, paneDead: false }),
      /identity changed/,
    );
  }
  const approvalPending = advance(panes, {
    type: "pane-authorization",
    gated: true,
    records: [],
    paneIdentity,
    paneDead: false,
    currentPid: 44,
  }).state;
  assert.match(
    rejection(approvalPending, {
      type: "pane-deduplication",
      records: [],
      paneIdentity,
      paneDead: false,
      defaultSocket: paneIdentity.socket,
      excludeCompleted: false,
      lockedSessions: [],
    }),
    /unexpected/,
  );
  assert.match(
    rejection(approvalPending, { type: "pane-approval-cwd", within: false }),
    /delegated cwd/,
  );
  const needsApproval = advance(approvalPending, { type: "pane-approval-cwd", within: true }).state;
  assert.equal(
    rejection(needsApproval, { type: "pane-approval-refused", reason: "denied" }),
    "denied",
  );
  const approvalJob = { pid: 55, token: "linux-proc:222" };
  assert.match(rejection(needsApproval, { type: "pane-approval-job" }), /no foreground job/);
  const approvalAuthorized = advance(needsApproval, {
    type: "pane-approval-job",
    job: approvalJob,
  }).state;
  assert.equal(
    rejection(approvalAuthorized, { type: "pane-approval-refused", reason: "denied" }),
    "denied",
  );
  assert.match(
    rejection(approvalAuthorized, {
      type: "pane-recheck",
      approvedPane: { ...paneIdentity, paneToken: undefined },
      currentPane: { ...paneIdentity, paneToken: undefined },
      paneDead: false,
    }),
    /process identity/,
  );
  const rechecked = advance(approvalAuthorized, {
    type: "pane-recheck",
    approvedPane: paneIdentity,
    currentPane: paneIdentity,
    paneDead: false,
  }).state;
  assert.match(
    rejection(rechecked, {
      type: "pane-job-rechecked",
      approvedJob: approvalJob,
      firstJob: { pid: 2, token: "a" },
    }),
    /Foreground job/,
  );
  const jobChecked = advance(rechecked, {
    type: "pane-job-rechecked",
    approvedJob: approvalJob,
    firstJob: approvalJob,
  }).state;
  assert.match(
    rejection(jobChecked, {
      type: "pane-approved",
      currentPane: paneIdentity,
      currentJob: { pid: 55, token: "linux-proc:222" },
      approvedSubject: {},
    }),
    /changed after approval/,
  );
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
  assert.match(
    rejection(dedupState, {
      type: "pane-approved",
      currentPane: paneIdentity,
      currentJob: { pid: 55, token: "linux-proc:222" },
      approvedSubject,
    }),
    /unexpected/,
  );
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
  assert.match(rejection(createPane, { type: "pane-log-path", within: true }), /unexpected/);
  assert.match(
    rejection(createPane, { type: "pane-log-facts", uid: 1, currentUid: 1, regular: true }),
    /unexpected/,
  );
  assert.match(
    rejection(readyPane({ gated: false }), { type: "pane-cwd", within: true }),
    /unexpected/,
  );
  assert.match(rejection(createPane, { type: "pane-cwd", within: false }), /delegated cwd/);
  const cwdPending = advance(createPane, { type: "pane-cwd", within: true }).state;
  assert.match(rejection(cwdPending, { type: "pane-cwd", within: false }), /unexpected/);
  assert.match(
    rejection(cwdPending, { type: "pane-log-facts", uid: 1, currentUid: 1, regular: true }),
    /unexpected/,
  );
  assert.match(
    rejection(cwdPending, { type: "pane-owner", lockedSessions: [], currentPid: 44 }),
    /unexpected/,
  );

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
  assert.match(
    rejection(existingPane, { type: "pane-owner", lockedSessions: [], currentPid: 44 }),
    /unexpected/,
  );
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
  assert.match(
    rejection(processCreate, {
      type: "process-cwd",
      expectedToken: "old",
      currentToken: "new",
      within: true,
    }),
    /identity changed during adoption/,
  );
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
  assert.match(
    rejection(empty(), {
      type: "pane-lock-candidate",
      metadata,
      paneIdentity,
      defaultSocket: "/tmux/socket",
    }),
    /not active/,
  );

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
  assert.match(
    rejection(pending, {
      type: "pane-update-record",
      current: { ...existing.metadata, childId: "changed" },
    }),
    /owner changed/,
  );
  assert.match(rejection(state, { type: "pane-update-record", current: metadata }), /unexpected/);
  assert.match(
    rejection(pending, {
      type: "pane-lock-candidate",
      metadata,
      paneIdentity,
      defaultSocket: "/tmux/socket",
    }),
    /unexpected/,
  );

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
