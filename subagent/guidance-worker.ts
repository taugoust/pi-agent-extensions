import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "@earendil-works/pi-ai";
import { randomBytes } from "node:crypto";
import { currentGuidanceScope, readBinding, sameWorker } from "./guidance-binding.ts";
import { requestGuidance } from "./guidance.ts";
import type {
  GuidanceInput,
  GuidanceScope,
  GuidanceUpstream,
} from "../shared/guidance-contract.ts";
import { installGuidanceHuman, type GuidanceHumanService } from "../shared/foreground-tasks.ts";

import { handoffRuntime, receiveRuntime } from "../shared/runtime-handoff.ts";
let runtimeEpoch = randomBytes(16).toString("hex");
const UNAVAILABLE =
  "Owning coordinator guidance unavailable. No child-to-human fallback or answer replay";

/** A rebind keeps the worker identity. Any other change makes the service stale. */
function sameBinding(launchScope: GuidanceScope | undefined): boolean {
  try {
    const current = readBinding();
    if (!launchScope) return current === "unavailable";
    return typeof current === "object" && sameWorker(launchScope, current.scope);
  } catch {
    return false;
  }
}

export function upstreamGuidance(): GuidanceUpstream | undefined {
  const launch = readBinding();
  if (!launch) return undefined;
  if (launch === "unavailable")
    return async () => {
      throw new Error(UNAVAILABLE);
    };
  const request = (input: GuidanceInput, signal?: AbortSignal, requestId?: string) => {
    const binding = readBinding();
    if (typeof binding !== "object" || !sameWorker(launch.scope, binding.scope))
      throw new Error("Stale or foreign guidance binding");
    return requestGuidance(binding, runtimeEpoch, input, signal, requestId);
  };
  return Object.defineProperty(request, "scope", {
    enumerable: true,
    get: () => currentGuidanceScope() ?? launch.scope,
  }) as GuidanceUpstream;
}
export function requestParentJob(
  callId: string,
  params: import("../shared/background-job.ts").JobParams,
  signal?: AbortSignal,
) {
  const binding = readBinding();
  if (typeof binding !== "object") throw new Error("Native parent job binding is unavailable");
  return requestGuidance(binding, runtimeEpoch, { kind: "parent-job", params }, signal, callId);
}
export default function guidanceWorker(pi: ExtensionAPI) {
  const upstream = upstreamGuidance();
  if (!upstream) return;
  let lifetime = new AbortController();
  const launchScope = currentGuidanceScope();
  let session: { id: string; current(): string } | undefined;
  const isCurrentWorker = () =>
    Boolean(
      session &&
      !lifetime.signal.aborted &&
      sameBinding(launchScope) &&
      session.current() === session.id,
    );
  let releaseCapability: (() => void) | undefined;
  const capability: GuidanceHumanService = {
    mode: "headless",
    workerEpoch: runtimeEpoch,
    supportedKinds: ["questionnaire"],
    isCurrentWorker,
    request: async (questionnaire: any, signal?: AbortSignal) => {
      if (!isCurrentWorker()) throw new Error("Stale or foreign guidance worker service");
      const answer = await upstream(
        { kind: "human", questionnaire },
        signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal,
      );
      if (answer.kind !== "human") throw new Error("Invalid human guidance result");
      return answer.answer;
    },
  };
  pi.on("session_start", async (_event, ctx) => {
    await receiveRuntime<string>(ctx.sessionManager, "guidance-worker", (epoch) => {
      runtimeEpoch = epoch;
      capability.workerEpoch = epoch;
    });
    lifetime.abort();
    lifetime = new AbortController();
    session = {
      id: ctx.sessionManager.getSessionId(),
      current: () => ctx.sessionManager.getSessionId(),
    };
    releaseCapability = installGuidanceHuman(capability);
  });
  pi.on("session_shutdown", (event, ctx) => {
    if (event.reason !== "quit")
      handoffRuntime(ctx.sessionManager, "guidance-worker", runtimeEpoch);
    lifetime.abort();
    session = undefined;
    releaseCapability?.();
  });
  pi.registerTool({
    name: "request_guidance",
    label: "Ask coordinator",
    description:
      "Ask your coordinator a work question and wait for its answer. Use it, not questionnaire " +
      "or notify_parent, for implementation and scope decisions. The coordinator passes on " +
      "questions outside its assignment. Questions about the user's own preferences use " +
      "questionnaire. An answer is advice and does not approve permission prompts.",
    promptGuidelines: [
      "Ask your coordinator work questions with request_guidance, not questionnaire. " +
        "Permission prompts are answered through the approval prompt, not guidance.",
    ],
    parameters: Type.Object(
      {
        prompt: Type.String({ minLength: 1, maxLength: 4096 }),
        context: Type.Optional(Type.String({ minLength: 1, maxLength: 8192 })),
      },
      { additionalProperties: false },
    ),
    async execute(_id, params, signal) {
      if (!isCurrentWorker()) throw new Error("Stale or foreign guidance worker service");
      const answer = await upstream(
        { kind: "guidance", ...params },
        signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal,
      );
      if (answer.kind !== "guidance") throw new Error("Invalid coordinator guidance result");
      return {
        content: [{ type: "text", text: answer.guidance }],
        details: { guidance: true, authority: "coordinator-advice-only" },
      };
    },
  });
}
