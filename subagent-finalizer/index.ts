/**
 * Subagent Finalizer Extension
 *
 * Gives long-running child Pi processes one urgent steering turn before their
 * context reaches automatic compaction or their AgentSH execution deadline.
 * Top-level Pi sessions remain inert.
 */

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";

import { step, type Event, type State } from "./finalizer-machine.js";

export {
  SUBAGENT_FINALIZE_THRESHOLD_PERCENT,
  SUBAGENT_DEADLINE_WARNING_LEAD_MS,
  subagentDeadlineWarningAt,
} from "./finalizer-machine.js";
export const AGENTSH_SUBAGENT_DEADLINE_ENV = "AGENTSH_SUBAGENT_DEADLINE_EPOCH_MS";

export const SUBAGENT_FINALIZE_MESSAGE =
  "URGENT: Context usage has exceeded 90%. Finish now and return your answer to the original " +
  "task immediately. " +
  "Stop investigating and making work/tool calls, except: if task_outcome is available and you " +
  "have not reported the current outcome, make one truthful task_outcome call, then return. " +
  "Use partial, blocked, or checkpointed when work is incomplete. Never claim delivered just to " +
  "finish. Report only evidence already obtained and any remaining work before automatic " +
  "compaction.";

export const SUBAGENT_DEADLINE_FINALIZE_MESSAGE =
  "URGENT: Your execution deadline is near. Finish now and return your answer to the original " +
  "task immediately. " +
  "Stop investigating and making work/tool calls, except: if task_outcome is available and you " +
  "have not reported the current outcome, make one truthful task_outcome call, then return. " +
  "Use partial, blocked, or checkpointed when work is incomplete. Never claim delivered just to " +
  "finish. Report only evidence already obtained and any remaining work before the supervisor " +
  "ends this subagent.";

export function isSubagentProcess(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.AGENTSH_SUBAGENT_ID?.trim() || env.PI_SUBAGENT_ID?.trim());
}

export function subagentDeadlineEpochMS(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env[AGENTSH_SUBAGENT_DEADLINE_ENV]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const deadline = Number(raw);
  if (!Number.isSafeInteger(deadline) || deadline <= 0) return undefined;
  return deadline;
}

export default function (pi: ExtensionAPI) {
  if (!isSubagentProcess()) return;

  let state: State = { warning: "not-warned", deadline: { status: "unarmed" } };
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

  const dispatch = (event: Event) => {
    const next = step(state, event);
    state = next.state;
    for (const effect of next.effects) {
      switch (effect.type) {
        case "clear-timer":
          if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
          deadlineTimer = undefined;
          break;
        case "arm-timer":
          deadlineTimer = setTimeout(() => {
            deadlineTimer = undefined;
            dispatch({ type: "timer-slice", now: Date.now() });
          }, effect.delayMS);
          deadlineTimer.unref?.();
          break;
        case "warn":
          pi.sendMessage(
            {
              customType: "subagent-finalizer",
              content:
                effect.reason === "context"
                  ? SUBAGENT_FINALIZE_MESSAGE
                  : SUBAGENT_DEADLINE_FINALIZE_MESSAGE,
              display: true,
            },
            { deliverAs: "steer", triggerTurn: true },
          );
          break;
      }
    }
  };

  pi.on("session_start", () => {
    dispatch({ type: "session-start", now: Date.now(), deadline: subagentDeadlineEpochMS() });
  });

  pi.on("session_shutdown", () => dispatch({ type: "shutdown" }));

  pi.on("turn_end", (event, ctx) => {
    dispatch({
      type: "turn-end",
      role: event.message.role,
      stopReason: "stopReason" in event.message ? event.message.stopReason : undefined,
      percent: ctx.getContextUsage()?.percent,
    });
  });
}
