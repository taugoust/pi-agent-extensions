// Replays delivery model traces against the real code.
//
// Real code driven:
//   shared/quiet-state.ts      the hub, installed on a fake Pi (appendEntry, sendMessage, a session
//                              tree with two branches, message_end, agent_settled, reloads, UI
//                              prompts, compaction and the /harness-state command)
//   subagent/guidance.ts       two GuidanceBrokers over real Unix sockets: C owns the worker, R is
//                              C's parent. The worker uses the real requestGuidance client
//   subagent/guidance-binding.ts  the worker's binding in process.env and rebindGuidance
//
// What is faked, and why:
//   - Timers and Date.now. The hub's timers fire when the model dispatches, and the clock
//     jumps past pacing and settle windows. Socket I/O stays real. While the model forbids a
//     send, the driver fires every hub timer anyway (the probe), and nothing may go out.
//   - A failed receipt write. appendEntry throws for one receipt (offerFails).
//   - Pi. sendMessage puts the message in a volatile queue. "persist" moves it into the current
//     branch and emits message_end. A crash drops the queue.
//   - A crash of C. The broker stops without writing its journal, its sockets die without a
//     cancel frame, and its hub disappears from globalThis like a new process.
//
// Compared after every step besides the model's projection: every wake message starts a turn,
// no wake goes out for anything the model doesn't know, and each broker's memory matches its
// journal.
import "./loader.mjs";
import net from "node:net";
import { syncBuiltinESMExports } from "node:module";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Tag client sockets with the process that opened them, so a crash can kill exactly those.
const originalConnect = net.createConnection;
let socketTag;
const tagged = new Map();
net.createConnection = function (...args) {
  const socket = originalConnect.apply(this, args);
  if (socketTag) {
    if (!tagged.has(socketTag)) tagged.set(socketTag, new Set());
    tagged.get(socketTag).add(socket);
  }
  return socket;
};
syncBuiltinESMExports();

const agentDir = mkdtempSync(join(tmpdir(), "delivery-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PAE_QUIET_STATE_DISABLED;
delete process.env.PI_QUIET_STATE_DISABLED;

const root = new URL("../../../../", import.meta.url);
const quietState = await import(new URL("shared/quiet-state.ts", root).href);
const guidance = await import(new URL("subagent/guidance.ts", root).href);
const binding = await import(new URL("subagent/guidance-binding.ts", root).href);
const machine = await import(new URL("subagent/guidance-machine.ts", root).href);
const { installQuietState, notifyParent, holdWakes, releaseHeldWakes } = quietState;
const { GuidanceBroker, GUIDANCE_ENV, guidanceHandle, guidanceTarget, handleTarget } = guidance;
const { guidanceRebinding, requestGuidance } = guidance;
const { readBinding, rebindGuidance } = binding;

// ---------------------------------------------------------------- Fake timers
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const realNow = Date.now;
let clock = 1_800_000_000_000;
const timers = new Set();
function fakeSetTimeout(fn, ms = 0, ...args) {
  const handle = {
    fn: () => fn(...args),
    due: clock + Math.max(0, Number(ms) || 0),
    unref: () => handle,
    ref: () => handle,
    hasRef: () => false,
    refresh: () => handle,
  };
  timers.add(handle);
  return handle;
}
function fakeClearTimeout(handle) {
  timers.delete(handle);
}
function installClock() {
  globalThis.setTimeout = fakeSetTimeout;
  globalThis.clearTimeout = fakeClearTimeout;
  Date.now = () => clock;
}
function removeClock() {
  globalThis.setTimeout = realSetTimeout;
  globalThis.clearTimeout = realClearTimeout;
  Date.now = realNow;
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms));
async function flush() {
  for (let i = 0; i < 12; i++) await tick();
}
async function fire(handle) {
  timers.delete(handle);
  clock = Math.max(clock, handle.due);
  handle.fn();
  await flush();
}

// ---------------------------------------------------------------- Fixed identities
const hex = (n) => randomBytes(n).toString("hex");
const id24 = (n) => n.toString(16).padStart(24, "0");
const WORKER_TASK = "worker-task";
const WORKER_CHILD = `subagent-child-${id24(1)}`;
const RPC_CHILD = `subagent-child-${id24(2)}`;
const COORD_TASK = "coordinator-task";
const COORD_CHILD = `subagent-child-${id24(3)}`;
const JOB = `subagent-job-${id24(4)}`;
const TERMINAL = "a".repeat(24);
const WORKER_EPOCH = hex(16);
const WORKER_RUNTIME = hex(16);
const COMPLETION = {
  kind: "subagent",
  id: `${JOB}:${WORKER_CHILD}:terminal:${TERMINAL}`,
  job_id: JOB,
  child_id: WORKER_CHILD,
  state: "completed",
  message: "Worker finished.",
  completion: true,
  through_sequence: 1,
};
const INPUT = {
  r1: { kind: "guidance", prompt: "Which approach should I take?" },
  r2: {
    kind: "human",
    questionnaire: {
      kind: "questionnaire",
      questions: [
        {
          id: "q1",
          prompt: "Ship it?",
          allowOther: false,
          options: [{ value: "yes", label: "Yes" }],
        },
      ],
    },
  },
};
const HUMAN_ANSWER = {
  kind: "questionnaire",
  cancelled: false,
  answers: [{ id: "q1", value: "yes", wasCustom: false }],
};
const RECEIPT_STATE = {
  queued: "RQueued",
  dispatching: "RDispatching",
  delivered: "RDelivered",
  consumed: "RConsumed",
};
const STATUS = {
  pending: "Pending",
  answered: "Answered",
  cancelled: "Cancelled",
  unavailable: "Unavailable",
};
const WAKES = ["c1", "g1", "n1"];

// The model's guidance wake for a broker record, as subagent/index.ts builds it.
function guidanceUpdate(record) {
  const { expectedRevision: _revision, ...identity } = guidanceTarget(record);
  const prompt =
    record.input.kind === "guidance" ? record.input.prompt : "Human questionnaire pending";
  return {
    kind: "notification",
    id: record.requestId,
    child_id: record.childId,
    guidance: identity,
    requires_guidance: true,
    message:
      `${record.input.kind}: ${prompt}\nAnswer ` +
      `with guidance reply, escalate or human using handle ${guidanceHandle(record)}. ` +
      `A notification is not an answer or permission.`,
  };
}

// ---------------------------------------------------------------- One trace's world
// The model's hold stands for every gate that only delays a wake. Each trace uses one of them:
// a Goal wake hold, an open UI prompt or a compaction. A gate that ends with the process is
// opened again after a restart or reload, as if the prompt or compaction started anew.
const GATES = ["hold", "ui", "compact"];
let serial = 0;
function newWorld() {
  serial++;
  const dir = mkdtempSync(join(tmpdir(), "delivery-diff-"));
  const world = {
    dir,
    session: `delivery-diff-${process.pid}-${serial}`,
    rootSession: `delivery-root-${process.pid}-${serial}`,
    entries: [],
    cur: "X",
    queue: [],
    idle: true,
    held: false,
    up: true,
    waits: { r1: { state: "WNone" }, r2: { state: "WNone" } },
    requestIds: { r1: `guidance:${hex(16)}`, r2: `guidance:${hex(16)}` },
    upstreamIds: {},
    noticeId: undefined,
    tokenToModel: new Map(),
    modelToToken: new Map(),
    inflight: new Map(),
    escalation: undefined,
    gate: GATES[serial % GATES.length],
    commands: new Map(),
    // Wakes and fields a known mismatch broke. They are not compared again in this trace.
    masks: new Set(),
    // The branches that were current at some point. Only then can a branch-scoped read differ.
    visited: new Set(["X"]),
    // Known mismatches found while applying a move, for example a resynced token.
    notes: [],
  };
  world.ctx = {
    hasUI: false,
    // Pi starts a turn for a queued wake message at once, so it is not idle while one waits.
    isIdle: () => world.idle && world.queue.length === 0,
    hasPendingMessages: () => world.queue.length > 0,
    sessionManager: {
      getSessionId: () => world.session,
      getBranch: () => world.entries.filter((e) => e.branch === world.cur).map((e) => e.entry),
      getEntries: () => world.entries.map((e) => e.entry),
    },
    ui: { setStatus() {}, notify() {} },
  };
  return world;
}

function makePi(world) {
  const handlers = new Map();
  return {
    handlers,
    on(name, fn) {
      handlers.set(name, [...(handlers.get(name) ?? []), fn]);
    },
    registerCommand(name, spec) {
      world.commands.set(name, spec.handler);
    },
    registerTool() {},
    appendEntry(customType, data) {
      if (world.failReceipt && customType === "harness-state-receipt")
        throw new Error("Session log write failed");
      world.entries.push({
        branch: world.cur,
        entry: { type: "custom", customType, data: structuredClone(data) },
      });
    },
    sendMessage(message, options) {
      world.queue.push({ message: structuredClone(message), options });
    },
  };
}

async function emit(world, name, event = {}) {
  for (const fn of world.pi?.handlers.get(name) ?? []) await fn(event, world.ctx);
}

function hubOf(world) {
  return globalThis.__paeQuietHarnessStateV2?.get(world.session);
}

// ---------------------------------------------------------------- Brokers and the hub
function upstream(world) {
  const request = (input, signal, requestId) => {
    const r = input.kind === "human" ? "r2" : "r1";
    world.upstreamIds[r] = requestId;
    socketTag = "C";
    try {
      return requestGuidance(world.cBinding, world.cRuntime, input, signal, requestId);
    } finally {
      socketTag = undefined;
    }
  };
  return Object.defineProperty(request, "scope", { get: () => world.cBinding.scope });
}

async function startC(world) {
  world.cRuntime = hex(16);
  world.cBinding = world.R.bind({
    ownerSessionId: world.rootSession,
    taskId: COORD_TASK,
    childId: COORD_CHILD,
    attempt: 1,
    workerEpoch: hex(16),
  });
  await startBrokerOnly(world);
}

async function startBrokerOnly(world) {
  const notify = (record) => {
    if (!world.quiet.enqueue(world.ctx, guidanceUpdate(record)))
      throw new Error("Notification not queued");
  };
  world.C = new GuidanceBroker(world.session, join(world.dir, "c"), notify, upstream(world));
  await world.C.start();
}

async function startHub(world) {
  world.pi = makePi(world);
  world.quiet = installQuietState(world.pi, 5);
  world.quiet.setGuidanceSource(() => world.C?.pendingNotifications().map(guidanceUpdate));
  await emit(world, "session_start", { reason: "startup" });
}

async function setupWorld() {
  const world = newWorld();
  world.R = new GuidanceBroker(world.rootSession, join(world.dir, "r"));
  await world.R.start();
  // The hub instance must exist before the broker can notify it.
  world.pi = makePi(world);
  world.quiet = installQuietState(world.pi, 5);
  await startC(world);
  world.quiet.setGuidanceSource(() => world.C?.pendingNotifications().map(guidanceUpdate));
  await emit(world, "session_start", { reason: "startup" });
  const launch = world.C.bind({
    ownerSessionId: world.session,
    taskId: WORKER_TASK,
    childId: WORKER_CHILD,
    attempt: 1,
    workerEpoch: WORKER_EPOCH,
  });
  process.env[GUIDANCE_ENV] = JSON.stringify(launch);
  world.tokenToModel.set(launch.token, 1);
  world.modelToToken.set(1, launch.token);
  world.unhold = holdWakes(world.session, () => world.held && world.gate === "hold");
  return world;
}

async function closeBroker(broker) {
  try {
    await broker?.close();
  } catch {
    /* already closed */
  }
}

async function teardownWorld(world) {
  world.escalation?.ac.abort();
  for (const wait of Object.values(world.waits)) wait.ac?.abort();
  await closeBroker(world.C);
  await closeBroker(world.R);
  for (const sockets of tagged.values()) for (const socket of sockets) socket.destroy();
  tagged.clear();
  world.unhold?.();
  globalThis.__paeQuietHarnessStateV2?.delete(world.session);
  timers.clear();
  delete process.env[GUIDANCE_ENV];
  await flush();
  rmSync(world.dir, { recursive: true, force: true });
}

// The process dies: nothing more is written, and every socket it held closes.
async function crashC(world) {
  const broker = world.C;
  broker.persist = () => {};
  broker.waiters.clear();
  for (const socket of tagged.get("C") ?? []) socket.destroy();
  tagged.delete("C");
  await broker.close();
  world.C = undefined;
}

// ---------------------------------------------------------------- Waiting for real I/O
function fingerprint(world) {
  return JSON.stringify([
    Object.values(world.waits).map((w) => w.state),
    world.C?.list().map((r) => [r.status, r.revision, !!r.forwarded]),
    world.R.list().map((r) => [r.status, r.revision]),
    world.queue.length,
    world.entries.length,
  ]);
}

async function quiesce(world) {
  let last = fingerprint(world),
    stable = 0;
  for (let i = 0; i < 400 && stable < 6; i++) {
    await flush();
    await sleep(2);
    const now = fingerprint(world);
    stable = now === last ? stable + 1 : 0;
    last = now;
  }
}

// ---------------------------------------------------------------- Moves
const otherBranch = (b) => (b === "X" ? "Y" : "X");

function cRecord(world, r) {
  return world.C?.list().find((record) => record.requestId === world.requestIds[r]);
}

// Fires one hub timer until Pi gets a message. Returns the messages it sent.
async function fireTimer(world, field) {
  const before = world.queue.length;
  clock += 60_000;
  world.quiet.reconcile(world.ctx);
  for (let i = 0; i < 30 && world.queue.length === before; i++) {
    const handle = hubOf(world)?.[field];
    if (!handle) break;
    await fire(handle);
  }
  return world.queue.slice(before);
}

// The model dispatched `ready`. A wake message must reach Pi and start a turn.
async function dispatch(world, field, ready, notSent) {
  const sent = await fireTimer(world, field);
  if (!sent.length) {
    // A known mismatch already broke one of these wakes. What follows is its consequence.
    if (ready.some((k) => world.masks.has(k))) return { stop: true };
    return { rule: notSent };
  }
  if (sent.some(({ options }) => options?.triggerTurn !== true)) return { rule: "no-turn" };
  return {};
}

async function gateOn(world) {
  if (world.gate === "ui") await emit(world, "ui_prompt_start");
  if (world.gate === "compact") await emit(world, "session_before_compact");
}

async function gateOff(world) {
  if (world.gate === "hold") releaseHeldWakes(world.session);
  if (world.gate === "ui") await emit(world, "ui_prompt_end");
  if (world.gate === "compact") await emit(world, "session_compact");
}

function startRequest(world, r) {
  const ac = new AbortController();
  const wait = { state: "Waiting", ac };
  world.waits[r] = wait;
  let promise;
  socketTag = `w:${r}`;
  try {
    const current = readBinding();
    promise = requestGuidance(current, WORKER_RUNTIME, INPUT[r], ac.signal, world.requestIds[r]);
  } catch (error) {
    promise = Promise.reject(error);
  } finally {
    socketTag = undefined;
  }
  promise.then(
    (answer) => {
      wait.state = "GotAnswer";
      wait.answer = answer;
    },
    (error) => {
      wait.state = "GotError";
      wait.error = String(error);
    },
  );
}

// The operator's recovery for a guidance dispatch the hub can't confirm.
async function retryUncertain(world, k) {
  const hub = hubOf(world);
  const item = [...(hub?.pending.values() ?? [])].find((i) => wakeOf(world, i.data) === k);
  const handler = world.commands.get("harness-state");
  if (!item || !handler) return false;
  await handler(`retry-guidance ${item.key}`, world.ctx);
  await settleWorld(world);
  return true;
}

// Returns { out } for calls that can be refused, a mismatch rule, or { stop } when a known
// mismatch made the move impossible to replay.
async function apply(world, step) {
  const { move, arg } = step;
  switch (move) {
    case "init":
    case "refused":
      return {};
    case "offer":
      world.quiet.enqueue(world.ctx, structuredClone(COMPLETION));
      return {};
    case "offerFails": {
      // The receipt write fails. The producer learns it from the return value.
      world.failReceipt = true;
      let accepted;
      try {
        accepted = world.quiet.enqueue(world.ctx, structuredClone(COMPLETION));
      } finally {
        world.failReceipt = false;
      }
      // Time passes before the producer offers again, past the hub's longest backoff.
      clock += 301_000;
      return { out: accepted ? "ok" : "refused" };
    }
    case "notice": {
      const result = notifyParent(world.session, RPC_CHILD, "tool-call-1", {
        message: "Pick a database.",
        requires_guidance: true,
      });
      world.noticeId = result.details.notification_id;
      return {};
    }
    case "consume":
      world.quiet.consumeCompletion(world.ctx, JOB, WORKER_CHILD, TERMINAL, 1);
      return {};
    case "dispatchCompletions":
      return dispatch(world, "completionTimer", step.state.inPi, "completion-not-sent");
    case "dispatchGuidance":
      return dispatch(world, "timer", step.state.inPi, "guidance-not-sent");
    case "persist": {
      if (!world.queue.length) return world.masks.size ? { stop: true } : { rule: "pi-empty" };
      // Pi takes every queued message at the turn boundary. A guidance steer can sit next to a
      // completion (#644). The model holds them as one message.
      const taken = world.queue.splice(0);
      world.idle = false;
      for (const { message } of taken) {
        world.entries.push({
          branch: world.cur,
          entry: {
            type: "custom_message",
            customType: message.customType,
            content: message.content,
            display: message.display,
            details: message.details,
            timestamp: new Date(clock).toISOString(),
          },
        });
        await emit(world, "message_end", {
          message: { role: "custom", customType: message.customType, details: message.details },
        });
      }
      return {};
    }
    case "redeliver": {
      // Pi lost the message. The acknowledgement window passes and the hub queues the wakes
      // again (#660). Only the ack timer fires, so the resend itself is the next dispatch move.
      world.queue = [];
      clock += 11_000;
      const hub = hubOf(world);
      if (hub?.ackTimer) await fire(hub.ackTimer);
      world.quiet.reconcile(world.ctx);
      await flush();
      return {};
    }
    case "settle":
      world.idle = true;
      await emit(world, "agent_settled");
      return {};
    case "prompt":
      world.idle = false;
      return {};
    case "navigate":
      world.cur = otherBranch(world.cur);
      world.visited.add(world.cur);
      return {};
    case "hold":
      world.held = true;
      await gateOn(world);
      return {};
    case "release":
      world.held = false;
      await gateOff(world);
      return {};
    case "crash":
      world.queue = [];
      world.idle = true;
      timers.clear();
      await crashC(world);
      globalThis.__paeQuietHarnessStateV2?.delete(world.session);
      world.pi = undefined;
      world.quiet = undefined;
      world.up = false;
      return {};
    case "restart":
      world.pi = makePi(world);
      world.quiet = installQuietState(world.pi, 5);
      await startC(world);
      world.quiet.setGuidanceSource(() => world.C?.pendingNotifications().map(guidanceUpdate));
      await emit(world, "session_start", { reason: "startup" });
      if (world.held) await gateOn(world);
      world.up = true;
      return {};
    case "reload":
      await emit(world, "session_shutdown", { reason: "reload" });
      await world.C.close();
      world.C = undefined;
      world.pi = makePi(world);
      world.quiet = installQuietState(world.pi, 5);
      await startBrokerOnly(world);
      world.quiet.setGuidanceSource(() => world.C?.pendingNotifications().map(guidanceUpdate));
      await emit(world, "session_start", { reason: "reload" });
      if (world.held) await gateOn(world);
      return {};
    case "request":
      startRequest(world, arg.r);
      return { call: true };
    case "reply": {
      const record = cRecord(world, arg.r);
      if (!record) return { out: "refused" };
      const predicted = machine.step(record, {
        type: "settle",
        target: handleTarget(record),
        epoch: world.C.epoch,
        live: world.C.pendingNotifications().some((r) => r.requestId === record.requestId),
        replyId: `reply-${arg.id}`,
        fingerprint: record.receipt?.fingerprint ?? "driver-first-reply",
        answer: { kind: "guidance", guidance: `answer-${arg.id}` },
        answeredBy: { kind: "agent", sessionId: world.C.ownerSessionId },
        at: "driver-time",
      });
      let result;
      try {
        world.C.reply(handleTarget(record), `reply-${arg.id}`, {
          kind: "guidance",
          guidance: `answer-${arg.id}`,
        });
        result = "ok";
      } catch {
        result = "refused";
      }
      if ((predicted.ok && record.input.kind === "guidance") !== (result === "ok"))
        throw new Error("Record reducer and real socket broker disagree on reply admission");
      return { out: result };
    }
    case "cancel":
      world.waits[arg.r].ac.abort();
      return {};
    case "drop":
      for (const socket of tagged.get(`w:${arg.r}`) ?? []) socket.destroy();
      return {};
    case "escalate": {
      const ac = new AbortController();
      const promise = world.C.forward(handleTarget(cRecord(world, "r1")), ac.signal);
      promise.catch(() => {});
      world.escalation = { ac, promise };
      return {};
    }
    case "escalateAbort":
      world.escalation.ac.abort();
      return {};
    case "upReply": {
      const r = arg.u === "u1" ? "r1" : "r2";
      const record = world.R.list().find((item) => item.requestId === world.upstreamIds[r]);
      if (!record) return { rule: "upstream-record-missing" };
      if (record.input.kind === "human")
        await world.R.askHuman(handleTarget(record), async () => HUMAN_ANSWER);
      else
        world.R.reply(handleTarget(record), `up-${arg.u}`, {
          kind: "guidance",
          guidance: "from-root",
        });
      return {};
    }
    case "replace":
      world.C.bind({
        ownerSessionId: world.session,
        taskId: WORKER_TASK,
        childId: WORKER_CHILD,
        attempt: 2,
        workerEpoch: hex(16),
      });
      return {};
    case "rebind": {
      const next = guidanceRebinding(readBinding().scope);
      if (!next) return { rule: "rebind-refused" };
      const t = step.state.lastTok;
      const known = world.modelToToken.get(t);
      // #399. A second rebind in one owner epoch drops the first token. From here on the model's
      // token stands for the newest one, which is what the worker can still use.
      if (known && known !== next.token) world.notes.push("token-reissued");
      world.modelToToken.set(t, next.token);
      world.tokenToModel.set(next.token, t);
      world.inflight.set(t, next);
      return {};
    }
    case "applyRebind":
      rebindGuidance(world.inflight.get(arg.t));
      return {};
    default:
      return { rule: `unknown-move-${move}` };
  }
}

// After a move: let sockets and timers settle, then let the hub catch up with the broker.
async function settleWorld(world) {
  await quiesce(world);
  if (world.up && world.quiet) {
    world.quiet.reconcile(world.ctx);
    await flush();
  }
}

// ---------------------------------------------------------------- Projections
function lastReceiptModel(s, k, branch) {
  let st = "RNone";
  for (const e of s.log)
    if (e.body.tag === "EReceipt" && e.body.value.key === k && (!branch || e.branch === branch))
      st = e.body.value.st;
  return st;
}
function messageCountModel(s, k) {
  return s.log.filter((e) => e.body.tag === "EMessage" && e.body.value.includes(k)).length;
}
function waitName(w) {
  return typeof w === "string" ? w : `${w.tag}:${w.value}`;
}
const OPEN = ["RQueued", "RDispatching"];

// The model state, flat, one field per thing compared.
function modelView(s) {
  const view = { tokens: [...s.tokens].sort(), journal: "same", extra: [] };
  for (const r of ["r1", "r2"]) {
    const x = s.recs[r];
    const none = x.status === "RecNone";
    view[`waits.${r}`] = waitName(s.waits[r]);
    view[`recs.${r}`] = none ? "RecNone" : `${x.status}/${x.rev}/${x.reply}`;
    view[`fwd.${r}`] = none ? false : x.fwd;
  }
  for (const u of ["u1", "u2"]) {
    const x = s.ups[u];
    view[`ups.${u}`] = x.status === "RecNone" ? "RecNone" : `${x.status}/${x.rev}`;
  }
  for (const k of WAKES) {
    const st = lastReceiptModel(s, k);
    view[`ledger.${k}`] = st;
    view[`pending.${k}`] = s.up ? OPEN.includes(st) : null;
    view[`wakes.${k}`] = messageCountModel(s, k) + (s.inPi.includes(k) ? 1 : 0);
    view[`inPi.${k}`] = s.inPi.includes(k);
  }
  return view;
}

function wakeOf(world, update) {
  if (!update) return undefined;
  if (update.guidance?.requestId === world.requestIds.r1) return "g1";
  if (update.kind === "subagent" && update.id === COMPLETION.id) return "c1";
  if (update.kind === "notification" && world.noticeId && update.id === world.noticeId) return "n1";
  return undefined;
}

function journal(world, which) {
  try {
    const dir = join(world.dir, which);
    const owner = readdirSync(dir)[0];
    return JSON.parse(readFileSync(join(dir, owner, "guidance.json"), "utf8")).records;
  } catch {
    return [];
  }
}

// What a broker holds in memory matches its journal once the I/O settled.
function journalsAgree(world) {
  const brief = (records) =>
    JSON.stringify(
      records.map((r) => [
        r.requestId,
        r.status,
        r.revision,
        r.forwarded?.requestId ?? null,
        r.receipt?.replyId ?? null,
        // Provenance is not a routing decision, but it shares the receipt durability seam.
        r.receipt?.answeredBy ?? null,
      ]),
    );
  const c = !world.C || brief(world.C.list()) === brief(journal(world, "c"));
  return c && brief(world.R.list()) === brief(journal(world, "r"));
}

function replyName(id) {
  if (!id) return "";
  if (id.startsWith("reply-")) return id.slice("reply-".length);
  if (id.startsWith("forward:")) return "fwd";
  return `?${id}`;
}

function answerName(answer) {
  if (answer?.kind === "human") return "fwd";
  const text = answer?.guidance ?? "";
  if (text === "from-root") return "fwd";
  return text.startsWith("answer-") ? text.slice("answer-".length) : `?${text}`;
}

// The real harness in the shape of modelView.
function realView(world) {
  const ledger = Object.fromEntries(WAKES.map((k) => [k, "RNone"]));
  const persisted = Object.fromEntries(WAKES.map((k) => [k, 0]));
  // Wakes for anything the model doesn't know, by key. The model has none.
  const extra = new Set();
  for (const { entry } of world.entries) {
    if (entry.type === "custom" && entry.customType === "harness-state-receipt") {
      const k = wakeOf(world, entry.data?.update);
      if (k) ledger[k] = RECEIPT_STATE[entry.data.state] ?? `?${entry.data.state}`;
      else extra.add(`receipt:${entry.data?.key}`);
    }
    if (entry.type === "custom_message" && entry.customType === "harness-state")
      for (const update of entry.details?.updates ?? []) {
        const k = wakeOf(world, update);
        if (k) persisted[k]++;
        else extra.add(`message:${update.id}`);
      }
  }
  const queued = new Set();
  for (const { message } of world.queue)
    for (const update of message.details?.updates ?? []) {
      const k = wakeOf(world, update);
      if (k) queued.add(k);
      else extra.add(`queued:${update.id}`);
    }
  // The real hub writes "delivered" for a completion as soon as Pi accepts it (#373). While the
  // message is still in Pi's queue that is the model's Dispatching. Once Pi lost it, it is not.
  const sentEarly = ledger.c1 === "RDelivered" && queued.has("c1") && persisted.c1 === 0;
  if (sentEarly) ledger.c1 = "RDispatching";
  const hub = hubOf(world);
  const open = new Set([...(hub?.pending.values() ?? [])].map((item) => wakeOf(world, item.data)));
  if (sentEarly) open.add("c1");
  const records = journal(world, "c");
  const view = { extra: [...extra].sort(), journal: journalsAgree(world) ? "same" : "behind" };
  for (const r of ["r1", "r2"]) {
    const x = records.find((record) => record.requestId === world.requestIds[r]);
    const reply = replyName(x?.receipt?.replyId);
    view[`recs.${r}`] = x ? `${STATUS[x.status]}/${x.revision}/${reply}` : "RecNone";
    view[`fwd.${r}`] = !!x?.forwarded;
    const w = world.waits[r];
    view[`waits.${r}`] = w.state === "GotAnswer" ? `GotAnswer:${answerName(w.answer)}` : w.state;
  }
  for (const u of ["u1", "u2"]) {
    const request = world.upstreamIds[u === "u1" ? "r1" : "r2"];
    const x = world.R.list().find((record) => record.requestId === request);
    view[`ups.${u}`] = x ? `${STATUS[x.status]}/${x.revision}` : "RecNone";
  }
  view.tokens = world.C
    ? [...world.C.bindings.entries()]
        .filter(([, b]) => b.scope.taskId === WORKER_TASK && b.scope.attempt === 1)
        .map(([token]) => world.tokenToModel.get(token) ?? "?")
        .sort()
    : [];
  for (const k of WAKES) {
    view[`ledger.${k}`] = ledger[k];
    view[`pending.${k}`] = world.up ? open.has(k) : null;
    view[`wakes.${k}`] = persisted[k] + (queued.has(k) ? 1 : 0);
    view[`inPi.${k}`] = queued.has(k);
  }
  return view;
}

// The order fields are compared in. The first unexplained one names the mismatch.
const WAKE_FIELDS = ["pending", "ledger", "wakes", "inPi"];
const FIELDS = [
  "waits.r1",
  "waits.r2",
  "recs.r1",
  "recs.r2",
  "fwd.r1",
  "fwd.r2",
  "ups.u1",
  "ups.u2",
  "tokens",
  "journal",
  ...WAKE_FIELDS.flatMap((field) => WAKES.map((k) => `${field}.${k}`)),
  "extra",
];
function wakeOfField(field) {
  const [kind, k] = field.split(".");
  return WAKE_FIELDS.includes(kind) ? k : undefined;
}
function masked(world, field) {
  return world.masks.has(field) || world.masks.has(wakeOfField(field));
}
function differences(world, model, real) {
  return FIELDS.filter((f) => !masked(world, f))
    .filter((f) => JSON.stringify(model[f]) !== JSON.stringify(real[f]))
    .map((f) => ({ field: f, model: model[f], real: real[f] }));
}

// ---------------------------------------------------------------- Known bugs
// Each known bug has its own rule name, and it is recognised only in the situation it explains.
// Another bug in the same field is a new rule.

// #398. The hub restores from the branch that was current at its last restore. That can only
// matter for a wake whose receipts on one branch say something else than the whole session.
const BRANCHES = ["X", "Y"];
function branchesDisagree(world, step, k) {
  if (world.visited.size < 2) return false;
  return [step.before, step.state].some(
    (s) => s && BRANCHES.some((b) => lastReceiptModel(s, k, b) !== lastReceiptModel(s, k)),
  );
}

// The known bug behind the differences of one wake, or undefined.
function wakeTag(world, step, k, diffs, real) {
  const only = (field) => diffs.length === 1 && diffs[0].field === field;
  // #373. The completion was marked delivered when Pi took it, and Pi lost it.
  if (k === "c1" && only("ledger.c1") && diffs[0].real === "RDelivered" && real["wakes.c1"] === 0)
    return { tag: "delivered-unsent", mask: [k] };
  // Design. A guidance dispatch lost in a crash stays uncertain until the operator retries it.
  const uncertain =
    k !== "c1" &&
    step.move === "restart" &&
    only(`ledger.${k}`) &&
    diffs[0].model === "RQueued" &&
    diffs[0].real === "RDispatching" &&
    real[`pending.${k}`] === true;
  if (uncertain) return { tag: "uncertain-dispatch", resync: k };
  if (branchesDisagree(world, step, k)) return { tag: "branch-restore", mask: [k] };
  return undefined;
}

function otherTag(step, diff) {
  // #399. An aborted escalation keeps its link.
  if (diff.field.startsWith("fwd.") && diff.model === false && diff.real === true)
    return { tag: "link-kept", mask: [diff.field] };
  // #399. An exact reply retry is refused after the owner reloaded.
  if (diff.field === "out" && step.move === "reply") {
    const x = step.before.recs[step.arg.r];
    const retry =
      diff.model === "ok" &&
      diff.real === "refused" &&
      x.status === "Answered" &&
      x.reply === step.arg.id &&
      x.epoch < step.before.epoch;
    if (retry) return { tag: "retry-refused" };
  }
  return undefined;
}

// Groups the differences by wake and names each group: by its known bug, or by its first field.
function classify(world, step, diffs, real) {
  const groups = new Map();
  for (const diff of diffs) {
    const unit = wakeOfField(diff.field) ?? diff.field;
    groups.set(unit, [...(groups.get(unit) ?? []), diff]);
  }
  return [...groups].map(([unit, list]) => {
    const k = wakeOfField(list[0].field);
    const known = k ? wakeTag(world, step, k, list, real) : otherTag(step, list[0]);
    const rule = `${step.move}:${known?.tag ?? list[0].field}`;
    return { rule, detail: list, order: FIELDS.indexOf(list[0].field), unit, ...known };
  });
}

/** A live link must name the request that was sent upstream. */
function forwardLinkMismatch(world) {
  const records = journal(world, "c");
  for (const r of ["r1", "r2"]) {
    const record = records.find((item) => item.requestId === world.requestIds[r]);
    const link = record?.forwarded?.requestId;
    if (link && link !== world.upstreamIds[r])
      return { request: r, link, upstream: world.upstreamIds[r] ?? null };
  }
}

// Compares the real state with the model after a step. The operator's recovery runs for a
// known uncertain dispatch, and then everything is compared again.
async function compare(world, step, result) {
  const link = forwardLinkMismatch(world);
  if (link) return [{ rule: `${step.move}:forward-link`, detail: link }];
  const model = modelView(step.state);
  if (result.call) result.out = world.waits[step.arg.r].state === "GotError" ? "refused" : "ok";
  const diffsOf = () => {
    const diffs = differences(world, model, realView(world));
    if (result.out !== undefined && result.out !== step.state.out)
      diffs.unshift({ field: "out", model: step.state.out, real: result.out });
    return diffs;
  };
  const found = classify(world, step, diffsOf(), realView(world));
  const resynced = [];
  for (const entry of found.filter((item) => item.resync))
    if (await retryUncertain(world, entry.resync)) resynced.push(entry);
  if (!resynced.length) return found;
  const again = classify(world, step, diffsOf(), realView(world));
  // The recovery did not help, so the difference is not the known one.
  for (const entry of again) if (entry.resync) entry.rule = `${step.move}:${entry.detail[0].field}`;
  return [...resynced, ...again];
}

// May the model send a wake now? If it may not, firing the hub's timers must send nothing.
function modelMaySend(s) {
  const open = (k) => lastReceiptModel(s, k) === "RQueued";
  if (!s.up || s.held) return false;
  // Guidance goes to a busy agent too (#644). Completions wait for an idle, empty Pi.
  if (["g1", "n1"].some(open)) return true;
  return s.idle && s.inPi.length === 0 && open("c1");
}

// Fires every hub timer while the model forbids a send. A wake that goes out anyway is a send
// the model doesn't allow: to a busy agent, past a hold, or with a message already in Pi.
async function probe(world, step) {
  if (!world.up || !world.quiet || modelMaySend(step.state)) return undefined;
  const hub = hubOf(world);
  // A wake a known bug left pending would go out, as that bug's consequence.
  const pending = [...(hub?.pending.values() ?? [])].map((item) => wakeOf(world, item.data));
  if (pending.some((k) => world.masks.has(k))) return undefined;
  const before = world.queue.length;
  clock += 60_000;
  for (const field of ["completionTimer", "timer"])
    for (let i = 0; i < 5 && world.queue.length === before; i++) {
      const handle = hubOf(world)?.[field];
      if (!handle) break;
      await fire(handle);
    }
  await flush();
  if (world.queue.length === before) return undefined;
  const sent = world.queue.slice(before).flatMap(({ message }) => message.details?.updates ?? []);
  return { rule: `${step.move}:sent-while-blocked`, detail: sent.map((u) => wakeOf(world, u)) };
}

// ---------------------------------------------------------------- Adapter
const expected = JSON.parse(readFileSync(new URL("../expected.json", import.meta.url), "utf8"));

// Replays one trace. A mismatch of a known rule does not end the trace: the wake or field it
// broke is masked, or the operator's recovery brings the real state back, and everything else
// is still compared. Any other mismatch ends the trace.
async function replayTrace(steps, known) {
  installClock();
  const world = await setupWorld();
  const covered = new Set();
  const mismatches = [];
  let last = 0;
  let stopped;
  try {
    for (const step of steps) {
      let result;
      try {
        result = await apply(world, step);
      } catch (error) {
        result = { rule: `${step.move}-threw`, error: String(error) };
      }
      await settleWorld(world);
      covered.add(step.move);
      last = step.index;
      if (result.stop) {
        stopped = step.move;
        break;
      }
      const found = world.notes.splice(0).map((note) => ({ rule: `${step.move}:${note}` }));
      if (result.rule)
        found.push({ rule: `${step.move}:${result.rule}`, detail: result.error, hard: true });
      else found.push(...(await compare(world, step, result)));
      const unknown = found
        .filter((item) => item.hard || !known.has(item.rule))
        .sort((a, b) => (a.order ?? -1) - (b.order ?? -1));
      for (const item of found) {
        const isKnown = !unknown.includes(item);
        if (!isKnown && item !== unknown[0]) continue;
        mismatches.push({
          rule: item.rule,
          step: step.index,
          move: step.move,
          detail: item.detail,
          known: isKnown,
        });
        if (isKnown) for (const field of item.mask ?? []) world.masks.add(field);
      }
      if (unknown.length) break;
      const blocked = await probe(world, step);
      if (blocked) {
        mismatches.push({ ...blocked, step: step.index, move: step.move, known: false });
        break;
      }
    }
  } finally {
    await teardownWorld(world);
    removeClock();
  }
  for (const mismatch of mismatches)
    if (mismatch.known) mismatch.replayedAfter = last - mismatch.step;
  return { mismatches, covered: [...covered], stopped };
}

export function adapter(name, step, options = {}) {
  const known = new Set(
    expected
      .filter((entry) => entry.adapter === name && !entry.unexplained)
      .map((entry) => entry.rule),
  );
  return {
    name,
    step,
    scenarios: options.scenarios ?? false,
    traces: options.traces,
    maxSteps: options.maxSteps,
    witnesses: options.witnesses ?? [],
    sandbox: true,
    replay: (steps) => replayTrace(steps, known),
    async teardown() {
      rmSync(agentDir, { recursive: true, force: true });
    },
  };
}
