import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "@earendil-works/pi-ai";
import { Text, truncateToWidth } from "@mariozechner/pi-tui";
import {
  forwardGuidance,
  GuidanceBroker,
  GUIDANCE_HISTORY_CUSTOM,
  guidanceHandle,
  guidanceListPage,
  handleTarget,
  type GuidanceRecord,
  type GuidanceTarget,
} from "./guidance.ts";
import { upstreamGuidance } from "./guidance-worker.ts";
import { recordGuidanceQuestion } from "../shared/goal-question-journal.ts";
import { uiText } from "../shared/task-presentation.ts";

const targetSchema = Type.Object(
  {
    ownerSessionId: Type.String(),
    ownerRuntimeEpoch: Type.String(),
    taskId: Type.String(),
    childId: Type.String(),
    attempt: Type.Integer({ minimum: 1 }),
    workerEpoch: Type.String(),
    goalId: Type.Optional(Type.String()),
    requestId: Type.String(),
    workerRuntimeEpoch: Type.String(),
    expectedRevision: Type.Integer({ minimum: 1 }),
  },
  { additionalProperties: false },
);
/** Installed by subagent, not auto-discovered as a second extension. */
export function installGuidance(
  pi: ExtensionAPI,
  root: string,
  notify: (ctx: any, record: GuidanceRecord) => void,
) {
  let broker: GuidanceBroker | undefined;
  // A late session_start after this instance shut down must not start an owner nobody closes.
  let shutDown = false;
  pi.on("session_start", async (_event, ctx) => {
    if (shutDown) return;
    try {
      await broker?.close();
      if (shutDown) return;
      broker = new GuidanceBroker(
        ctx.sessionManager.getSessionId(),
        root,
        (record) => notify(ctx, record),
        upstreamGuidance(),
        {
          observe: recordGuidanceQuestion,
          archive(record) {
            pi.appendEntry(GUIDANCE_HISTORY_CUSTOM, {
              ownerSessionId: ctx.sessionManager.getSessionId(),
              record,
            });
          },
          hasRequest(requestId) {
            return ctx.sessionManager
              .getEntries()
              .some(
                (entry: any) =>
                  entry.type === "custom" &&
                  entry.customType === GUIDANCE_HISTORY_CUSTOM &&
                  entry.data?.ownerSessionId === ctx.sessionManager.getSessionId() &&
                  entry.data?.record?.requestId === requestId,
              );
          },
        },
      );
      await broker.start();
    } catch (error) {
      try {
        await broker?.close();
      } catch {
        /* retain original startup error */
      }
      broker = undefined;
      if (ctx.hasUI) ctx.ui.notify(`Coordinator guidance unavailable: ${String(error)}`, "warning");
    }
  });
  pi.on("session_shutdown", async () => {
    shutDown = true;
    try {
      await broker?.close();
    } catch {
      /* Old pending records recover as unavailable, never replay. */
    } finally {
      broker = undefined;
    }
  });
  pi.registerTool({
    name: "guidance",
    label: "Coordinator guidance",
    description: [
      "Answer request_guidance questions from your own workers.",
      "list shows waiting requests, each with a handle.",
      "Pass the handle to reply, escalate or human.",
      "reply takes a unique replyId and your answer, and resumes the worker.",
      "escalate sends a question outside your assignment to your parent.",
      "human asks the user through the questionnaire, top level only, and returns the user's",
      "answer. Leave the user's preferences to the user.",
      "Permission prompts are answered through the approval prompt, not guidance.",
      "Cancelled or unavailable requests can't be answered.",
    ].join(" "),
    parameters: Type.Object(
      {
        operation: Type.Union([
          Type.Literal("list"),
          Type.Literal("reply"),
          Type.Literal("escalate"),
          Type.Literal("human"),
        ]),
        handle: Type.Optional(
          Type.String({
            pattern: "^guidance-[0-9a-f]{24}$",
            description: "Request handle from guidance list or a guidance notification.",
          }),
        ),
        target: Type.Optional(targetSchema),
        replyId: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 128,
            description: "Required for operation=reply. Unique idempotency ID for this answer.",
          }),
        ),
        guidance: Type.Optional(Type.String({ minLength: 1, maxLength: 8192 })),
        offset: Type.Optional(Type.Integer({ minimum: 0 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 4 })),
      },
      { additionalProperties: false },
    ),
    renderCall(args: any, theme: any) {
      return new Text(
        `${theme.fg("toolTitle", theme.bold("guidance"))} ` +
          theme.fg("muted", args.operation ?? ""),
        0,
        0,
      );
    },
    renderResult(result: any, options: any, theme: any) {
      if (result.isError) {
        const error = result.content?.find((part: any) => part.type === "text")?.text;
        const summary = String(error || "Guidance request failed")
          .split(/\r?\n/, 1)[0]
          .slice(0, 200);
        return new Text(summary, 0, 0);
      }
      const presentation = result.details?.guidance_presentation;
      if (!presentation) return new Text("Guidance result unavailable", 0, 0);
      if (!options.expanded && presentation.operation !== "list") {
        // One line in Main's chat. Ctrl+O shows the full answer. The worker payload is not changed.
        const detail = uiText(
          String(presentation.answer || presentation.question || "").replace(/\s+/g, " "),
          80,
        );
        const labels: Record<string, string> = {
          pending: "Pending",
          answered: "Answered",
          cancelled: "Cancelled",
          unavailable: "Unavailable",
        };
        const label = labels[String(presentation.status)] ?? "Guidance";
        const summary =
          theme.fg("toolOutput", `${label}${detail ? ` · ${detail}` : ""}`) +
          theme.fg("muted", " (Ctrl+O to expand)");
        return {
          render: (width: number) => [truncateToWidth(summary, width)],
          invalidate() {},
        };
      }
      const line = (label: string, value: unknown) =>
        typeof value === "string" && value ? `${label}: ${value}` : "";
      let text = "";
      if (presentation.operation === "list") {
        const records = presentation.records ?? [];
        text = records
          .map((item: any) => {
            const question = item.question || "Human questionnaire";
            const context = options.expanded ? line("Context", item.context) : "";
            return (
              `${item.worker} · ${item.status}\n  ${question}` +
              `${context ? `\n  ${context}` : ""}`
            );
          })
          .join("\n");
        if (presentation.nextOffset !== undefined)
          text +=
            `${text ? "\n" : ""}${presentation.total} total · ` +
            `next page at ${presentation.nextOffset}`;
        if (!text) text = "No guidance requests";
      } else {
        text = [
          line("Question", presentation.question),
          line("Answer", presentation.answer),
          line("Status", presentation.status),
        ]
          .filter(Boolean)
          .join("\n");
      }
      return new Text(theme.fg("toolOutput", text || "Guidance result unavailable"), 0, 0);
    },
    async execute(_id, params, signal, _update, ctx) {
      const sessionId = ctx.sessionManager.getSessionId();
      // Another runtime of this session (Paseo or the terminal) may own guidance. Forward to it
      // instead of failing (#667).
      const local = broker?.ownerSessionId === sessionId ? broker : undefined;
      let result: unknown;
      if (params.operation === "list") {
        if (params.handle || params.target || params.replyId || params.guidance)
          throw new Error("list accepts no reply fields");
        const offset = params.offset ?? 0,
          limit = params.limit ?? 2;
        result = local
          ? guidanceListPage(local.list(), offset, limit)
          : await forwardGuidance(root, sessionId, { operation: "list", offset, limit }, signal);
      } else if (!local) {
        if (params.offset !== undefined || params.limit !== undefined)
          throw new Error("Pagination fields are list-only");
        const which = params.handle
          ? { handle: params.handle as string }
          : { target: params.target as GuidanceTarget };
        if (params.operation === "reply") {
          if (!params.replyId || !params.guidance)
            throw new Error("Reply requires replyId and guidance");
          result = await forwardGuidance(
            root,
            sessionId,
            {
              operation: "reply",
              ...which,
              replyId: params.replyId,
              answer: { kind: "guidance", guidance: params.guidance },
            },
            signal,
          );
        } else if (params.operation === "escalate") {
          if (params.replyId !== undefined || params.guidance !== undefined)
            throw new Error("Escalation/human accepts no model answer fields");
          result = await forwardGuidance(
            root,
            sessionId,
            { operation: "escalate", ...which },
            signal,
          );
        } else
          throw new Error(
            "A human question is shown by the runtime that owns this session's guidance. " +
              "Answer it there",
          );
      } else {
        const broker = local;
        if (params.offset !== undefined || params.limit !== undefined)
          throw new Error("Pagination fields are list-only");
        if (!!params.handle === !!params.target)
          throw new Error(
            "Give the request's handle from guidance list " +
              "(or, for compatibility, its exact target), not both",
          );
        // The handle resolves to the full authenticated target server-side; the broker still checks
        // owner, attempt, epochs and revision exactly as for an explicit target.
        const record = params.handle
          ? broker.list().find((candidate) => guidanceHandle(candidate) === params.handle)
          : undefined;
        if (params.handle && !record)
          throw new Error(
            "Unknown, stale or foreign guidance handle. Run guidance list for the current one",
          );
        const target = record ? handleTarget(record) : (params.target as GuidanceTarget);
        if (params.operation === "reply") {
          if (!params.replyId || !params.guidance)
            throw new Error("Reply requires replyId and guidance");
          result = broker.reply(target, params.replyId, {
            kind: "guidance",
            guidance: params.guidance,
          });
        } else {
          if (params.replyId !== undefined || params.guidance !== undefined)
            throw new Error("Escalation/human accepts no model answer fields");
          if (params.operation === "escalate") result = await broker.forward(target, signal);
          else
            result = await broker.askHuman(target, async (input, waiterSignal) => {
              if (input.kind !== "questionnaire" || typeof (ctx as any).executeTool !== "function")
                throw new Error("Existing top-level questionnaire interaction unavailable");
              const outcome = await (ctx as any).executeTool(
                "questionnaire",
                { questions: input.questions },
                { signal: signal ? AbortSignal.any([signal, waiterSignal]) : waiterSignal },
              );
              const details = outcome.result?.details;
              if (details?.timedOut) throw new Error("Questionnaire timed out.");
              if (
                outcome.isError ||
                !details ||
                details.failure ||
                typeof details.cancelled !== "boolean" ||
                (details.cancelled && details.cancelledByHuman !== true)
              )
                throw new Error(
                  "Top-level questionnaire did not return a verified result. " +
                    "Request remains pending",
                );
              return {
                kind: "questionnaire",
                cancelled: details.cancelled,
                answers: (details.answers ?? []).map(({ id, value, wasCustom }: any) => ({
                  id,
                  value,
                  wasCustom,
                })),
              };
            });
        }
      }
      const records =
        params.operation === "list" ? (result as any).records : [result as GuidanceRecord];
      const presentation =
        params.operation === "list"
          ? {
              operation: "list",
              records: records.map((record: GuidanceRecord) => ({
                worker: `Worker ${record.childId.slice(0, 8)}`,
                status: record.status,
                question:
                  record.input.kind === "guidance"
                    ? record.input.prompt
                    : record.input.questionnaire.questions
                        .map((question: any) => question.prompt)
                        .join(" · "),
                ...(record.input.kind === "guidance" && record.input.context
                  ? { context: record.input.context }
                  : {}),
              })),
              total: (result as any).total,
              ...((result as any).nextOffset !== undefined
                ? { nextOffset: (result as any).nextOffset }
                : {}),
            }
          : {
              operation: params.operation,
              question:
                (records[0] as GuidanceRecord).input.kind === "guidance"
                  ? (records[0] as GuidanceRecord).input.prompt
                  : (records[0] as GuidanceRecord).input.questionnaire.questions
                      .map((question: any) => question.prompt)
                      .join(" · "),
              answer:
                (records[0] as GuidanceRecord).receipt?.answer.kind === "guidance"
                  ? (records[0] as GuidanceRecord).receipt.answer.guidance
                  : (records[0] as GuidanceRecord).receipt?.answer.kind === "human"
                    ? JSON.stringify((records[0] as GuidanceRecord).receipt.answer.answer)
                    : "",
              status: (records[0] as GuidanceRecord).status,
            };
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        details: { coordinatorGuidance: true, guidance_presentation: presentation },
      };
    },
  });
  return {
    pending(ctx: any): GuidanceRecord[] | undefined {
      if (!broker || broker.ownerSessionId !== ctx.sessionManager.getSessionId()) return undefined;
      return broker.pendingNotifications();
    },
  };
}
