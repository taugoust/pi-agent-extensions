import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".json"))
      return {
        shortCircuit: true,
        format: "module",
        source: `export default ${readFileSync(new URL(url), "utf8")}`,
      };
    return nextLoad(url, context);
  },
  resolve(specifier, context, next) {
    if (specifier.endsWith(".json") && specifier.startsWith("."))
      return {
        shortCircuit: true,
        url: `data:text/javascript,${encodeURIComponent(
          `export default ${readFileSync(new URL(specifier, context.parentURL), "utf8")}`,
        )}`,
      };
    if (specifier === "@earendil-works/pi-coding-agent") {
      const source = [
        "export const getAgentDir=()=>process.env.PI_CODING_AGENT_DIR;",
        "export const buildSessionContext=()=>({messages:[]});",
      ].join("");
      return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` };
    }
    if (specifier === "@earendil-works/pi-ai") {
      const source = [
        "const f=()=>false;",
        "export{f as isContextOverflow,f as isRetryableAssistantError};",
        "export const StringEnum=(values,options)=>({values,options});",
      ].join("");
      return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` };
    }
    if (specifier === "typebox") {
      const source = [
        "const schema=(...args)=>args;",
        "export const Type={Array:schema,Boolean:schema,Integer:schema,Object:schema,",
        "Optional:schema,String:schema};",
      ].join("");
      return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(source)}` };
    }
    if (specifier === "@earendil-works/pi-tui")
      return {
        shortCircuit: true,
        url: `data:text/javascript,${encodeURIComponent(
          "export const stripTerminalSequences=(value)=>String(value);",
        )}`,
      };
    if (specifier.endsWith(".js") && specifier.startsWith(".")) {
      try {
        return next(specifier.replace(/\.js$/, ".ts"), context);
      } catch {}
    }
    return next(specifier, context);
  },
});
process.env.PI_CODING_AGENT_DIR ??= "/tmp/pi-worker-interrupt-context-test";
const { registerGoalLifecycle } = await import("../workflows/goal/lifecycle.ts");
import {
  clearParentInterruptedTurn,
  consumeParentInterruptedTurn,
  installWorkerInterruptContext,
  markParentInterruptedTurn,
  setWorkerTurnGeneration,
} from "./worker-interrupt-context.ts";

test("registered Goal agent_end consumes the parent marker before idle cleanup", async () => {
  const sessionId = "goal-worker-interrupt-order";
  const clearContext = installWorkerInterruptContext(sessionId, "assigned-goal");
  const handlers = new Map<string, Function>();
  let stopCount = 0;
  let continuations = 0;
  const goal: any = {
    id: "goal",
    activationId: "activation",
    status: "active",
    text: "Goal",
    tasks: [],
    iteration: 0,
  };
  const runtime: any = {
    activeGoal: goal,
    consumeSelfAbortedTurn: () => false,
    ownsWorkflow: (current: any) => current?.status === "active",
    canRecordGoalUsage: () => true,
    enforceGoalLimitsAtBoundary() {},
    consumeSelfAbortedTurn: () => false,
    finishAgentRun: () => ({
      goalId: "goal",
      activationId: "activation",
      origin: "manual",
      toolAttempted: false,
    }),
    hasActiveBudgetWrapUp: () => false,
    shouldHandleGoalBudgetWrapUpAtAgentEnd: () => false,
    hasContinuationWorkForGoal: () => false,
    incrementGoal: (current: any) => ({ ...current, iteration: current.iteration + 1 }),
    recordGoalUsage: () => true,
    limitActiveGoalForBudget: () => false,
    goalToolsAvailable: () => true,
    clearGoalRecoveryForGoal() {},
    recordAutomaticRunProgress: () => false,
    persistGoal() {},
    updateStatus() {},
    requestContinuation() {
      continuations++;
    },
    stopActiveGoal(_ctx: unknown, current: any) {
      stopCount++;
      runtime.activeGoal = { ...current, status: "paused" };
      return runtime.activeGoal;
    },
    clearSettledSafetyTracking() {},
  };
  const pi: any = { on: (name: string, handler: Function) => handlers.set(name, handler) };
  const ctx: any = {
    sessionManager: { getSessionId: () => sessionId },
    ui: { notify() {} },
  };
  registerGoalLifecycle(pi, runtime, {} as any);
  const endAbortedTurn = () =>
    handlers.get("agent_end")!(
      {
        messages: [{ role: "assistant", stopReason: "aborted", content: [] }],
      },
      ctx,
    );

  try {
    setWorkerTurnGeneration(sessionId, 8);
    assert.equal(markParentInterruptedTurn(sessionId, 8), true);

    // This invokes the production Goal agent_end hook while the parent interrupt is in flight.
    endAbortedTurn();
    assert.equal(stopCount, 0);
    assert.equal(continuations, 1);
    assert.equal(runtime.activeGoal.status, "active");
    clearParentInterruptedTurn(sessionId, 8);

    // A later user abort goes through the same production hook but cannot reuse the marker.
    setWorkerTurnGeneration(sessionId, 9);
    endAbortedTurn();
    assert.equal(stopCount, 1);
    assert.equal(runtime.activeGoal.status, "paused");
  } finally {
    clearContext();
  }
});

test("an explicit Goal pause remains effective during an in-flight parent interrupt", () => {
  const sessionId = "goal-worker-interrupt-stop-race";
  const clearContext = installWorkerInterruptContext(sessionId, "assigned-goal");
  const handlers = new Map<string, Function>();
  const goal: any = { id: "goal", activationId: "activation", status: "paused" };
  const runtime: any = {
    activeGoal: goal,
    consumeSelfAbortedTurn: () => false,
    ownsWorkflow: () => false,
    canRecordGoalUsage: () => false,
    enforceGoalLimitsAtBoundary() {},
    consumeSelfAbortedTurn: () => false,
    hasActiveBudgetWrapUp: () => false,
    finishAgentRun: () => ({ goalId: "goal", activationId: "activation", origin: "manual" }),
    isActiveGoalUnowned: () => false,
    clearContinuationWork() {},
    clearGoalRecovery() {},
    clearSettledSafetyTracking() {},
  };
  const pi: any = { on: (name: string, handler: Function) => handlers.set(name, handler) };
  const ctx: any = { sessionManager: { getSessionId: () => sessionId } };
  registerGoalLifecycle(pi, runtime, {} as any);
  try {
    setWorkerTurnGeneration(sessionId, 3);
    assert.equal(markParentInterruptedTurn(sessionId, 3), true);
    handlers.get("agent_end")!(
      {
        messages: [{ role: "assistant", stopReason: "aborted", content: [] }],
      },
      ctx,
    );
    assert.equal(runtime.activeGoal.status, "paused");
    clearParentInterruptedTurn(sessionId, 3);
    assert.equal(consumeParentInterruptedTurn(sessionId), false);
  } finally {
    clearContext();
  }
});
