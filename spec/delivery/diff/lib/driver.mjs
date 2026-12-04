// Replays delivery model traces against the real code.
//
// Real code driven:
//   shared/quiet-state.ts      the hub, installed on a fake Pi (appendEntry, sendMessage, a session
//                              tree with two branches, message_end, agent_settled, reloads)
//   subagent/guidance.ts       two GuidanceBrokers over real Unix sockets: C owns the worker, R is
//                              C's parent. The worker uses the real requestGuidance client
//   subagent/guidance-binding.ts  the worker's binding in process.env and rebindGuidance
//
// What is faked, and why:
//   - Timers and Date.now. The hub's timers fire only when the model dispatches, and the clock
//     jumps past pacing and settle windows without firing anything. Socket I/O stays real.
//   - Pi. sendMessage puts the message in a volatile queue. "persist" moves it into the current
//     branch and emits message_end. A crash drops the queue.
//   - A crash of C. The broker stops without writing its journal, its sockets die without a
//     cancel frame, and its hub disappears from globalThis like a new process.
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
      `${record.input.kind}: ${Array.from(prompt).slice(0, 120).join("")}. Answer ` +
      `with guidance reply, escalate or human using handle ${guidanceHandle(record)}. ` +
      `A notification is not an answer or permission.`,
  };
}

// ---------------------------------------------------------------- One trace's world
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
    noticeId: undefined,
    tokenToModel: new Map(),
    modelToToken: new Map(),
    inflight: new Map(),
    escalation: undefined,
  };
  world.ctx = {
    hasUI: false,
    isIdle: () => world.idle,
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
    registerCommand() {},
    registerTool() {},
    appendEntry(customType, data) {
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
  world.unhold = holdWakes(world.session, () => world.held);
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

async function fireTimer(world, field) {
  clock += 60_000;
  world.quiet.reconcile(world.ctx);
  for (let i = 0; i < 30 && world.queue.length === 0; i++) {
    const handle = hubOf(world)?.[field];
    if (!handle) break;
    await fire(handle);
  }
  return world.queue.length > 0;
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

// Returns { out } for calls that can be refused, or a mismatch rule.
async function apply(world, step) {
  const { move, arg } = step;
  switch (move) {
    case "init":
    case "refused":
      return {};
    case "offer":
      world.quiet.enqueue(world.ctx, structuredClone(COMPLETION));
      return {};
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
      return (await fireTimer(world, "completionTimer")) ? {} : { rule: "completion-not-sent" };
    case "dispatchGuidance":
      return (await fireTimer(world, "timer")) ? {} : { rule: "guidance-not-sent" };
    case "persist": {
      const { message } = world.queue.shift();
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
      world.idle = false;
      await emit(world, "message_end", {
        message: { role: "custom", customType: message.customType, details: message.details },
      });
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
      return {};
    case "hold":
      world.held = true;
      return {};
    case "release":
      world.held = false;
      releaseHeldWakes(world.session);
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
      return {};
    case "request":
      startRequest(world, arg.r);
      return { call: true };
    case "reply": {
      const record = cRecord(world, arg.r);
      if (!record) return { out: "refused" };
      try {
        world.C.reply(handleTarget(record), `reply-${arg.id}`, {
          kind: "guidance",
          guidance: `answer-${arg.id}`,
        });
        return { out: "ok" };
      } catch {
        return { out: "refused" };
      }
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
      const link = cRecord(world, r)?.forwarded?.requestId;
      const record = world.R.list().find((item) => item.requestId === link);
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
      if (known && known !== next.token) return { rule: "rebind-reissues-token" };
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

// ---------------------------------------------------------------- Projections
function lastReceiptModel(s, k) {
  let st = "RNone";
  for (const e of s.log)
    if (e.body.tag === "EReceipt" && e.body.value.key === k) st = e.body.value.st;
  return st;
}
function messageCountModel(s, k) {
  return s.log.filter((e) => e.body.tag === "EMessage" && e.body.value.includes(k)).length;
}
function waitName(w) {
  return typeof w === "string" ? w : `${w.tag}:${w.value}`;
}

function modelView(s) {
  const ledger = Object.fromEntries(WAKES.map((k) => [k, lastReceiptModel(s, k)]));
  const recs = Object.fromEntries(
    ["r1", "r2"].map((r) => {
      const x = s.recs[r];
      return [r, x.status === "RecNone" ? "RecNone" : `${x.status}/${x.rev}/${x.reply}/${x.fwd}`];
    }),
  );
  return {
    pending: s.up
      ? WAKES.filter((k) => ["RQueued", "RDispatching"].includes(ledger[k])).sort()
      : null,
    ledger,
    wakes: Object.fromEntries(
      WAKES.map((k) => [k, messageCountModel(s, k) + (s.inPi.includes(k) ? 1 : 0)]),
    ),
    inPi: [...s.inPi].sort(),
    recs,
    ups: { u1: s.ups.u1.status, u2: s.ups.u2.status },
    waits: { r1: waitName(s.waits.r1), r2: waitName(s.waits.r2) },
    tokens: [...s.tokens].sort(),
  };
}

function wakeOf(world, update) {
  if (!update) return undefined;
  if (update.guidance?.requestId === world.requestIds.r1) return "g1";
  if (update.kind === "subagent" && update.id === COMPLETION.id) return "c1";
  if (update.kind === "notification" && world.noticeId && update.id === world.noticeId) return "n1";
  return undefined;
}

function journal(world) {
  try {
    const owner = readdirSync(join(world.dir, "c"))[0];
    return JSON.parse(readFileSync(join(world.dir, "c", owner, "guidance.json"), "utf8")).records;
  } catch {
    return [];
  }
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

function realView(world) {
  const ledger = Object.fromEntries(WAKES.map((k) => [k, "RNone"]));
  const persisted = Object.fromEntries(WAKES.map((k) => [k, 0]));
  for (const { entry } of world.entries) {
    if (entry.type === "custom" && entry.customType === "harness-state-receipt") {
      const k = wakeOf(world, entry.data?.update);
      if (k) ledger[k] = RECEIPT_STATE[entry.data.state] ?? `?${entry.data.state}`;
    }
    if (entry.type === "custom_message" && entry.customType === "harness-state")
      for (const update of entry.details?.updates ?? []) {
        const k = wakeOf(world, update);
        if (k) persisted[k]++;
      }
  }
  const queued = new Set();
  for (const { message } of world.queue)
    for (const update of message.details?.updates ?? []) {
      const k = wakeOf(world, update);
      if (k) queued.add(k);
    }
  // The real hub writes "delivered" for a completion as soon as Pi accepts it (#373). While the
  // message is still in Pi's queue that is the model's Dispatching. Once Pi lost it, it is not.
  const sentEarly = ledger.c1 === "RDelivered" && queued.has("c1") && persisted.c1 === 0;
  if (sentEarly) ledger.c1 = "RDispatching";
  const hub = hubOf(world);
  const open = [...(hub?.pending.values() ?? [])].map((item) => wakeOf(world, item.data));
  if (sentEarly) open.push("c1");
  const pending = world.up ? [...new Set(open)].filter(Boolean).sort() : null;
  const records = journal(world);
  const recs = Object.fromEntries(
    ["r1", "r2"].map((r) => {
      const x = records.find((record) => record.requestId === world.requestIds[r]);
      return [
        r,
        x
          ? `${STATUS[x.status]}/${x.revision}/${replyName(x.receipt?.replyId)}/${!!x.forwarded}`
          : "RecNone",
      ];
    }),
  );
  const ups = Object.fromEntries(
    ["u1", "u2"].map((u) => {
      const link = records.find(
        (record) => record.requestId === world.requestIds[u === "u1" ? "r1" : "r2"],
      )?.forwarded?.requestId;
      const x = link && world.R.list().find((record) => record.requestId === link);
      return [u, x ? STATUS[x.status] : "RecNone"];
    }),
  );
  const waits = Object.fromEntries(
    ["r1", "r2"].map((r) => {
      const w = world.waits[r];
      return [r, w.state === "GotAnswer" ? `GotAnswer:${answerName(w.answer)}` : w.state];
    }),
  );
  const tokens = world.C
    ? [...world.C.bindings.entries()]
        .filter(([, b]) => b.scope.taskId === WORKER_TASK && b.scope.attempt === 1)
        .map(([token]) => world.tokenToModel.get(token) ?? "?")
        .sort()
    : [];
  return {
    pending,
    ledger,
    wakes: Object.fromEntries(WAKES.map((k) => [k, persisted[k] + (queued.has(k) ? 1 : 0)])),
    inPi: [...queued].sort(),
    recs,
    ups,
    waits,
    tokens,
  };
}

// The first field that differs, in a fixed order, names the mismatch.
const FIELDS = [
  "waits.r1",
  "waits.r2",
  "recs.r1",
  "recs.r2",
  "ups.u1",
  "ups.u2",
  "tokens",
  "pending",
  "ledger.c1",
  "ledger.g1",
  "ledger.n1",
  "wakes.c1",
  "wakes.g1",
  "wakes.n1",
  "inPi",
];
function pick(view, field) {
  return field.split(".").reduce((value, key) => value?.[key], view);
}
function differences(model, real) {
  return FIELDS.filter((f) => JSON.stringify(pick(model, f)) !== JSON.stringify(pick(real, f))).map(
    (f) => ({ field: f, model: pick(model, f), real: pick(real, f) }),
  );
}

// ---------------------------------------------------------------- Adapter
export function adapter(name, step, options = {}) {
  return {
    name,
    step,
    scenarios: options.scenarios ?? false,
    traces: options.traces,
    maxSteps: options.maxSteps,
    sandbox: true,
    async replay(steps) {
      installClock();
      const world = await setupWorld();
      const covered = new Set();
      const mismatches = [];
      try {
        for (const step of steps) {
          let result;
          try {
            result = await apply(world, step);
          } catch (error) {
            result = { rule: `${step.move}-threw`, error: String(error) };
          }
          await quiesce(world);
          if (world.up && world.quiet) {
            world.quiet.reconcile(world.ctx);
            await flush();
          }
          covered.add(step.move);
          if (result.rule) {
            mismatches.push({
              rule: `${step.move}:${result.rule}`,
              step: step.index,
              move: step.move,
              detail: result.error ?? result.rule,
            });
            break;
          }
          const model = modelView(step.state);
          const real = realView(world);
          if (result.call)
            result.out = world.waits[step.arg.r].state === "GotError" ? "refused" : "ok";
          const diff = differences(model, real);
          if (result.out !== undefined && result.out !== step.state.out)
            diff.unshift({ field: "out", model: step.state.out, real: result.out });
          if (diff.length) {
            mismatches.push({
              rule: `${step.move}:${diff[0].field}`,
              step: step.index,
              move: step.move,
              detail: diff,
            });
            break;
          }
        }
      } finally {
        await teardownWorld(world);
        removeClock();
      }
      return { mismatches, covered: [...covered] };
    },
    async teardown() {
      rmSync(agentDir, { recursive: true, force: true });
    },
  };
}
