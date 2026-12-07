import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const { HeadlessForegroundManager } = await import(process.env.HEADLESS_MODULE);
const { step } = await import(
  new URL("./headless-owner-machine.ts", pathToFileURL(process.env.HEADLESS_MODULE))
);
const input = createInterface({ input: process.stdin });
const root = process.env.HEADLESS_ROOT;
const owner = "owner-session";
const role = process.env.HEADLESS_ROLE ?? "owner";
const managers = new Map();
let releaseShutdown;
let closing;
let pendingActivation;
let pendingActivationSettled = false;
let releaseActivationGap;
let activationGap;

function send(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}
function manager(instance) {
  let value = managers.get(instance);
  if (!value) {
    value = new HeadlessForegroundManager(
      root,
      () => "cancel",
      () => true,
    );
    // Historical candidates predate the extraction and still exercise the real shell.
    const transition = value.ownerTransition?.bind(value);
    if (transition)
      value.ownerTransition = (event) => {
        const expected = step(value.ownerMachine, event);
        try {
          const effect = transition(event);
          assert.equal(expected.accepted, true);
          assert.deepEqual(value.ownerMachine, expected.state);
          assert.equal(effect, expected.effect);
          return effect;
        } catch (error) {
          if (expected.accepted) throw error;
          assert.equal(error.message, expected.error);
          throw error;
        }
      };
    managers.set(instance, value);
  }
  return value;
}
function lockPath() {
  const key = createHash("sha256").update(owner).digest("hex").slice(0, 32);
  return `${root}/headless-owner-${key}.lock`;
}
function processToken(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (fields[0] === "Z" || fields[0] === "X" || !/^\d+$/.test(fields[19] ?? "")) return null;
    return `${pid}:${fields[19]}`;
  } catch {
    return null;
  }
}
function record() {
  try {
    return JSON.parse(readFileSync(lockPath(), "utf8"));
  } catch {
    return null;
  }
}
function managerStatus(instance) {
  const value = managers.get(instance);
  if (value && !value.ownerMachine && value.ownerLock === lockPath()) {
    if (!value.closed) return "Active";
    if (value.shutdownPromise) return "Closing";
  }
  const state = value?.ownerMachine;
  if (state?.lock === lockPath()) {
    if (state.phase === "active") return "Active";
    if (state.phase === "closing") return "Closing";
  }
  if (instance === "new" && pendingActivation && !pendingActivationSettled) return "Pending";
  return "Inactive";
}
function projection() {
  const lock = record();
  const instances = role === "owner" ? ["old", "new"] : ["foreign"];
  const managers = Object.fromEntries(
    instances.map((instance) => [instance, managerStatus(instance)]),
  );
  const sessionPid = Object.values(managers).some(
    (status) => status === "Active" || status === "Closing",
  )
    ? process.pid
    : 0;
  return {
    role,
    process: { pid: process.pid, token: processToken(process.pid) },
    managers,
    locks: lock ? [lock] : [],
    sessionPid,
  };
}
async function initialize(stale = false) {
  if (stale) {
    manager("new");
    const token = processToken(process.pid);
    if (!token) throw new Error("Cannot verify stale-lock process identity");
    writeFileSync(lockPath(), JSON.stringify({ pid: process.pid, token }), {
      flag: "wx",
      mode: 0o600,
    });
    return;
  }
  manager(role === "owner" ? "old" : "foreign").activate(owner);
}
async function apply(action) {
  if (action === "snapshot") {
    // Return the current real manager and lock projection without taking an action.
  } else if (action === "init") {
    if (role === "owner") await initialize(false);
  } else if (action === "initStaleSelf") {
    await initialize(true);
  } else if (action === "beginShutdown") {
    const old = manager("old");
    const finish = old.finishShutdown.bind(old);
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    old.finishShutdown = async (...args) => {
      await gate;
      return finish(...args);
    };
    releaseShutdown = release;
    closing = old.shutdown(false);
  } else if (action === "finishShutdown") {
    releaseShutdown?.();
    releaseShutdown = undefined;
    await closing;
    closing = undefined;
  } else if (action === "activateNew" || action === "recoverOwnService") {
    const next = manager("new");
    const registry = globalThis[Symbol.for("pi-agent-extensions.headless-owners.v1")];
    const previous = registry?.get(lockPath());
    if (previous?.closing && typeof next.awaitOwnerShutdown === "function") {
      const original = next.awaitOwnerShutdown.bind(next);
      activationGap = new Promise((resolve) => (releaseActivationGap = resolve));
      next.awaitOwnerShutdown = (target, shutdown) =>
        original(
          target,
          shutdown.then(() => activationGap),
        );
    }
    const activation = next.activate(owner);
    if (activation && typeof activation.then === "function") {
      pendingActivation = activation;
      pendingActivationSettled = false;
      void activation.then(
        () => {
          pendingActivationSettled = true;
        },
        () => {
          pendingActivationSettled = true;
        },
      );
    }
  } else if (action === "completePendingActivation" || action === "refusePendingActivation") {
    releaseActivationGap?.();
    releaseActivationGap = undefined;
    try {
      await pendingActivation;
      return { accepted: action === "completePendingActivation" };
    } catch {
      return { accepted: action === "refusePendingActivation" };
    }
  } else if (action === "activateForeign") {
    manager("foreign").activate(owner);
  } else if (action === "refusedForeignActivation") {
    try {
      manager("foreign").activate(owner);
      return { accepted: true };
    } catch {
      return { accepted: false };
    }
  } else if (action === "stopForeignOwner") {
    await manager("foreign").shutdown(false);
  } else if (action === "refusedActivateNew" || action === "refusedRecoverOwnService") {
    try {
      manager("new").activate(owner);
      return { accepted: true };
    } catch {
      return { accepted: false };
    }
  } else if (action === "waitForShutdown" || action === "foreignProcessStart") {
    // These are orchestration edges. Their process effect is managed by the trace driver.
  } else {
    throw new Error(`No real manager action for model edge ${action}`);
  }
  return { accepted: true };
}

input.on("line", async (line) => {
  const { action } = JSON.parse(line);
  try {
    const result = await apply(action);
    send({ ...result, projection: projection() });
  } catch (error) {
    send({ accepted: false, error: String(error), projection: projection() });
  }
});
